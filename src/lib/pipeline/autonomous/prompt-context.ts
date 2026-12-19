/**
 * prompt-context.ts — the loop's context-assembly, separated from the
 * prompt template.
 *
 * WHAT THIS IS
 * ───────────
 * The coherence-debt fix (#4 from the 10/10 list). The enhance prompt
 * used to be a 6-block string concat that knew about 8 subsystems:
 * postmortems, ancestral RAG, prior-art, lessons (promoted + bounded),
 * rejected transforms, arch context, provenance, goals — each with its
 * own try/catch assembly inline, then 3 template literals (refactor /
 * visual-polish / schema) each concatenating a different subset.
 *
 * Adding a context source meant editing 3 template strings + the
 * inline assembly. This module separates the ASSEMBLY (which blocks,
 * in what order, with what budgets, fail-soft) from the TEMPLATE (the
 * role / job / format / hard rules). Adding a context source is now
 * ONE function, not a 40-line template edit.
 *
 * THE CONTRACT
 * ───────────
 * buildEnhanceContext(filePath, relPath, mode) → {
 *   systemBlocks: string[],   // ordered, already-wrapped, ready to join
 *   userBlocks: string[],     // ordered, ready to join
 *   lessonIds: string[],      // for the verdict feedback loop
 * }
 *
 * - Each block is fail-soft: "" on any error, and the array filters
 *   empties out so the joined string has no empty blocks.
 * - The ORDER is the documented prompt structure (see the loop's
 *   self-enhance-loop.ts comments): operating constraints → postmortem
 *   → provenance → rejected → ancestral → priorArt (refactor only) →
 *   lessons. This module owns that order; the template doesn't.
 * - MODE-AGNOSTIC blocks (operating, postmortem, provenance, rejected,
 *   ancestral, lessons) are included in both refactor and visual-polish.
 *   MODE-SPECIFIC blocks (priorArt, archContext) are excluded from
 *   visual-polish (the engine corpus is backend logic; arch context is
 *   less relevant for styling changes).
 * - The caller (the loop) still owns `goalsBullets` (it's rendered into
 *   the role body inside the template, not the system tail) and the
 *   file content (goes into the user prompt).
 *
 * WHY THIS IS BETTER
 * ──────────────────
 * - Adding a context source = add one assembly line + one array push.
 *   No template edit.
 * - The order is explicit + named, not implicit in a 40-line literal.
 * - Each block's fail-soft contract is in ONE place (this module), not
 *   duplicated across 3 try/catches.
 * - The template is a thin role/format/hard-rules string — readable.
 *
 * PERFORMANCE: same as before. The blocks are computed once per
 * enhanceFile call; this module just collects them into arrays instead
 * of inline-concatenating. No extra DB calls, no extra LLM calls.
 */

import { postmortemStore } from "../postmortem/postmortem-store";
import { queryRelevantPostmortems, formatAncestralPromptBlock } from "../postmortem/ancestral-rag";
import { searchEngines, formatPriorArtBlock } from "./githistory-corpus";
import {
  getPromotedProcedures,
  getLessonsForPrompt,
  formatOperatingConstraintsBlock,
  formatLessonsBlock,
  markInjected,
  lessonsEnabled,
  type LessonRow,
} from "./lesson-store";
import {
  getRejectedTransformsForFile,
  formatRejectedTransformsBlock,
} from "./mutation-corpus";
import { buildArchContext } from "./arch-context";
import { buildProvenanceDigestForPrompt } from "./provenance-digest";
import { buildMutationPolicyBlock } from "./mutation-policy";
import { buildSurvivalPriorsBlock } from "./survival-weights";
import { sanitizeExternalForPrompt } from "../red-team/prompt-scrub";
import { getGraftHints, markInjected as markGraftInjected, type GraftCandidate } from "./graft-ledger";

export interface EnhanceContext {
  /** Ordered system-prompt blocks (fail-soft, empties filtered). The
   *  caller joins them and appends to the role/format template. */
  systemBlocks: string[];
  /** Ordered user-prompt blocks (fail-soft, empties filtered). The
   *  caller joins them and appends to the file-content template. */
  userBlocks: string[];
  /** The lesson IDs injected this cycle (for the verdict feedback loop
   *  in runCycle — the wrapper after the enhanceFile call). */
  lessonIds: string[];
  /** The content of the file being processed. */
  fileContent?: string;
  /** The path of the file being processed. */
  filePath?: string;
}

/** Build the enhance context for one file. One DB/git call per block
 *  (fail-soft), collected into ordered arrays. The caller decides which
 *  template (refactor / visual-polish / schema) to splice into.
 *
 *  `mode` controls which blocks are included:
 *    - "refactor": all blocks (operoting, postmortem, provenance,
 *      rejected, ancestral, priorArt, lessons; archContext in user).
 *    - "visual-polish": all EXCEPT priorArt + archContext (the engine
 *      corpus is backend logic; arch context is less relevant for
 *      styling changes).
 *    - "schema": operating, postmortem, provenance, rejected, lessons
 *      (no ancestral, no priorArt, no archContext — schema is a single
 *      file with no imports neighborhood). */
export async function buildEnhanceContext(
  filePath: string,
  relPath: string,
  mode: "refactor" | "visual-polish" | "schema",
): Promise<EnhanceContext> {
  // Validate input parameters
  if (!filePath || typeof filePath !== "string") {
    throw new Error("filePath must be a non-empty string");
  }
  if (!relPath || typeof relPath !== "string") {
    throw new Error("relPath must be a non-empty string");
  }
  if (!["refactor", "visual-polish", "schema"].includes(mode)) {
    throw new Error(`Invalid mode: ${mode}. Must be "refactor", "visual-polish", or "schema"`);
  }

  const systemBlocks: string[] = [];
  const userBlocks: string[] = [];
  let lessonIds: string[] = [];

  // ── 1. POSTMORTEM (per-file active constraint) ──────────────────
  let postmortemBlock = "";
  let postmortemActive = false;
  let postmortemSymptom = ""; // Declared before use
  try {
    const postmortem = await postmortemStore.getConstraintsForFile("self", "main", relPath);
    postmortemActive = postmortem.hasActivePostmortem;
    postmortemBlock = postmortemActive ? `\n${postmortem.promptBlock}\n` : "";
    postmortemSymptom = postmortem.symptom ?? "";
  } catch (error) {
    console.error(`Failed to retrieve postmortem constraints for ${relPath}:`, error);
    /* best-effort */
  }

  // Pre-calculate common keyword components
  const pathKeyword = relPath.replace(/[\/\\]/g, " ").replace(/\.[a-z]+$/, "");
  const ancestralKeyword = postmortemSymptom ? `${postmortemSymptom} ${pathKeyword}` : pathKeyword;

  // ── 2. ANCESTRAL RAG (verified postmortems from OTHER files) ────
  let ancestralBlock = "";
  // ── 3. PRIOR-ART RAG (GitHistory-Sync fleet corpus) ─────────────
  let priorArtBlock = "";
  const priorArtLimit = 3;

  if (mode !== "schema") {
    try {
      // Run Ancestral and Prior-Art in parallel if mode allows both
      const [ancestralResult, priorArtResult] = await Promise.all([
        (async () => {
          const ancestral = await queryRelevantPostmortems({
            keyword: ancestralKeyword,
            excludeFilePath: relPath,
            repo: "self",
            limit: 5,
          });
          return formatAncestralPromptBlock(ancestral);
        })(),
        (async () => {
          if (mode === "refactor") {
            const engineHits = searchEngines(ancestralKeyword, priorArtLimit);
            // Prior-art hits carry foreign repo/commit content — scrub
            // injection tokens before the block is framed (see the graft
            // note in formatGraftHintsBlock above).
            return sanitizeExternalForPrompt(formatPriorArtBlock(engineHits), 2400);
          }
          return "";
        })()
      ]);
      ancestralBlock = ancestralResult;
      priorArtBlock = priorArtResult;
    } catch (error) {
      console.error(`Failed to retrieve RAG data for ${relPath}:`, error);
      /* best-effort */
    }
  }

  // ── 4. LESSONS (promoted procedures + bounded general rules) ───
  let operatingBlock = "";
  let lessonsBlock = "";
  try {
    // ENABLED BY DEFAULT (operator directive 2026-12-10: the ordinary
    // lesson injection mechanism stays on). The switch lives in
    // lessonsEnabled() (lesson-store.ts) — set the LESSONS_ENABLED
    // meta-param to 0 to suspend. The outcome-attribution caveat still
    // applies: verdicts are all-or-nothing per mutation, so per-lesson
    // scores track the baseline pass rate rather than each lesson's own
    // effect; treat them as investigation prompts until attribution is
    // per-lesson.
    if (await lessonsEnabled()) {
      const promoted: LessonRow[] = await getPromotedProcedures();
      const ls = await getLessonsForPrompt();
      const all = [...promoted, ...ls];
      if (all.length > 0) {
        lessonIds = all.map((x) => x.id);
        operatingBlock = formatOperatingConstraintsBlock(promoted);
        lessonsBlock = formatLessonsBlock(ls);
        // Only mark lessons as injected if we actually have lesson IDs
        if (lessonIds.length > 0) {
          await markInjected(lessonIds);
        }
      }
    }
  } catch (error) {
    console.error(`Failed to retrieve lessons for ${relPath}:`, error);
    /* lessons are an amplifier, not a gate */
  }

  // ── 5. REJECTED TRANSFORMS (this file's exhausted space) ────────
  let rejectedBlock = "";
  try {
    const rejected = await getRejectedTransformsForFile(relPath);
    rejectedBlock = formatRejectedTransformsBlock(rejected);
  } catch (error) {
    console.error(`Failed to retrieve rejected transforms for ${relPath}:`, error);
    /* best-effort */
  }

  // ── 6. ARCH CONTEXT (2-hop neighborhood) ───────────────────────
  let archContextBlock = "";
  if (mode === "refactor") {
    try {
      const arch = buildArchContext(filePath);
      if (arch.summary.length > 0) {
        archContextBlock = `\n--- ARCHITECTURE CONTEXT (2-hop neighborhood, ${arch.fileCount} files parsed, hop=${arch.hopCount}) ---\n${arch.summary}\n--- END ARCHITECTURE CONTEXT ---\n`;
      }
    } catch (error) {
      console.error(`Failed to build arch context for ${filePath}:`, error);
      /* arch context is a vision amplifier, not a gate */
    }
  }

  // ── 7. PROVENANCE DIGEST (the loop's own history with this file) ─
  let provenanceBlock = "";
  try {
    provenanceBlock = await buildProvenanceDigestForPrompt(relPath);
  } catch (error) {
    console.error(`Failed to build provenance digest for ${relPath}:`, error);
    /* best-effort */
  }

  // ── 3.25 SURVIVAL PRIORS (Phase 1: lifetime class survival + this
  //    file's own record — the MaxEnt proxy read path). Mode-agnostic:
  //    every mutation has a file class. Fail-soft, budget-capped in the
  //    module, prior-not-command framing (same contract as the policy
  //    block). Cached across calls (5-min TTL in survival-weights).
  let survivalBlock = "";
  try {
    survivalBlock = await buildSurvivalPriorsBlock(relPath);
  } catch (error) {
    console.error(`Failed to build survival priors for ${relPath}:`, error);
    /* a prior, not a gate */
  }

  // ── 3.75 MUTATION POLICY (learned transform-family prior) ────────
  let policyBlock = "";
  if (mode === "refactor") {
    try {
      policyBlock = await buildMutationPolicyBlock();
    } catch (error) {
      console.error(`Failed to build mutation policy block for ${relPath}:`, error);
      /* the policy is a prior, not a gate */
    }
  }

  // ── 8. GRAFT HINTS (siphoned external lessons — the autonomous
  //    siphon's read stage, 2026-12-01). Candidate lessons from the
  //    ExternalGraft ledger ride the proposal prompt so the loop's OWN
  //    choice (framing or judgment) can turn one into a mutation — which
  //    then still passes the same gauntlet as every other mutation.
  //    Least-recently-injected first, so lessons rotate instead of the
  //    newest monopolizing. Refactor mode only: the graft framing (and
  //    any external adaptation) is a source-mutation concern; visual-
  //    polish and schema cycles stay untouched by external material.
  //    Fail-soft: empty on any error = pre-siphon behavior.
  let graftBlock = "";
  if (mode === "refactor") {
    try {
      const hints = await getGraftHints(3);
      if (hints.length > 0) {
        graftBlock = formatGraftHintsBlock(hints);
        // Stamp AFTER formatting succeeds — injectedAt is evidence that a
        // proposal prompt carried the lesson (accumulates for the future
        // promotion wiring). Fire-and-forget; must never fail the cycle.
        const graftRowIds = hints.map((h) => h.id).filter((x): x is string => typeof x === "string");
        if (graftRowIds.length > 0) {
          await markGraftInjected(graftRowIds);
        }
      }
    } catch (error) {
      console.error(`Failed to build graft hints block for ${relPath}:`, error);
      /* the siphon is an amplifier, not a gate */
    }
  }

  // ── ASSEMBLE THE ORDERED BLOCKS ────────────────────────────────
  // The documented prompt structure (self-enhance-loop.ts comments):
  //   1. operating constraints (promoted procedures, always-on)
  //   2. postmortem (the active per-file constraint)
  //   3. provenance (the loop's wider history)
  //   3.25 survival priors (lifetime class survival — Phase 1)
  //   3.5 mutation policy (learned transform prior) — refactor only
  //   4. rejected transforms (the exhausted space)
  //   5. ancestral (cross-file wisdom)
  //   6. priorArt (fleet corpus) — refactor only
  //   7. lessons (general rules, bounded)
  //   8. graft hints (siphoned external lessons) — refactor only
  if (operatingBlock) systemBlocks.push(operatingBlock);
  if (postmortemBlock) systemBlocks.push(postmortemBlock);
  if (provenanceBlock) systemBlocks.push(provenanceBlock);
  if (survivalBlock) systemBlocks.push(survivalBlock);
  if (policyBlock) systemBlocks.push(policyBlock);
  if (rejectedBlock) systemBlocks.push(rejectedBlock);
  if (ancestralBlock) systemBlocks.push(ancestralBlock);
  if (priorArtBlock) systemBlocks.push(priorArtBlock);
  if (lessonsBlock) systemBlocks.push(lessonsBlock);
  if (graftBlock) systemBlocks.push(graftBlock);

  if (archContextBlock) userBlocks.push(archContextBlock);

  return { systemBlocks, userBlocks, lessonIds };
}

/** Render siphoned lessons as a proposal-prompt block. Concepts with
 *  citations, never code — the block reads as analysis, not a patch.
 *  The instruction frame ("adapting or ignoring is your call") keeps
 *  the loop's autonomy: hints, not orders. */
function formatGraftHintsBlock(hints: GraftCandidate[]): string {
  const lines = hints.map((h, i) => {
    // External content — scrub injection tokens (role-tag spoofing,
    // chat-template markers, control/zero-width chars) before it rides
    // the proposal prompt. (Grafted 2026-12-19 from dalek-caan-engine's
    // prompt-scrub; delimiter neutralization deliberately NOT ported —
    // the loop's own `---` framing must survive.)
    const evidenceLines = h.evidence
      .slice(0, 2)
      .map((e) => `${sanitizeExternalForPrompt(e.path, 160)} — ${sanitizeExternalForPrompt(e.why, 240)}`);
    
    const citesBlock = evidenceLines.length > 0 
      ? `\n   evidence: ${evidenceLines.join("; ")}` 
      : "";

    const hintTargets = h.targetHints.length > 0 
      ? ` (may apply to: ${h.targetHints.map((t) => sanitizeExternalForPrompt(t, 60)).join(", ")})` 
      : "";
      
    return `${i + 1}. [${sanitizeExternalForPrompt(h.systemId, 80)}] ${sanitizeExternalForPrompt(h.lesson, 600)}${hintTargets}${citesBlock}`;
  });
  
  return (
    `\n--- EXTERNAL ARCHITECTURAL LESSONS (siphoned read-only from other autonomous systems; ` +
    `source licences recorded in the ledger) ---\n` +
    `${lines.join("\n")}\n` +
    `--- END EXTERNAL LESSONS (adapting or ignoring these is your call; never transcribe their code — re-derive concepts in this file's own idiom) ---\n`
  );
}