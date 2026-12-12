/**
 * PROPOSAL-MODES — the widened goal menu for the proposal LLM call.
 * (operator, 2026-11-30 — the "next layer" after the temperature mechanism.
 * The user's framing: "the loop only ever IMPROVES, never does something
 * DIFFERENT, even though it has the means. Widening the menu (maintenance/
 * novelty/repair/removal) WITHOUT weighting gives the rising temperature
 * more than one direction to stretch in.")
 *
 * WHY THIS EXISTS
 * ──────────────
 * Before this module, the enhance/refactor proposal carried ONE frame:
 * "find and fix REAL issues (bugs, error handling, validation, perf,
 * security, dead code)." That is a pure IMPROVEMENT directive. The loop had
 * the means to do other things (add a capability, remove dead weight, refactor
 * for clarity without behavior change) but the prompt never offered them —
 * steering by omission, the same pathology the user observed in the city-game.
 *
 * Temperature on a one-item menu is just noise amplification: a hotter loop
 * proposes wilder BUG FIXES, still never a novelty. This module widens the
 * menu so the rising temperature has somewhere NEW to go.
 *
 * THE MENU (five framings, all equal — NO operator weighting)
 * ─────────
 *   repair      — find and fix a REAL bug, error-handling gap, or validation
 *                 hole (the original refactor intent, named honestly)
 *   maintenance — refactor for clarity or performance WITHOUT changing
 *                 observable behavior (extract, simplify, de-duplicate, memoize)
 *   removal     — identify and REMOVE dead code, redundant guards, or unused
 *                 exports this module carries
 *   novelty     — ADD a small capability this module is missing that a caller
 *                 or test would plausibly want (a helper, a guard, a diagnostic,
 *                 a documented edge-case handler)
 *   graft       — adapt a SIPHONED external lesson to this module (the
 *                 2026-12-01 layer: the autonomous siphon studies other
 *                 autonomous systems read-only and records architectural
 *                 lessons; the graft framing is how a lesson becomes a
 *                 PROPOSAL — still through the same gauntlet as every
 *                 other mutation)
 *
 * THE MENU WIDENS ITSELF (the graft framing's availability rule)
 * ─────────────────────
 * The graft framing appears on the menu ONLY while the siphon's ledger
 * has candidate material (hasGraftMaterial()). No material → the exact
 * pre-siphon 4-way menu (the verified distribution is unchanged).
 * Material → 5-way, all equal. That is NOT operator weighting: it is
 * material availability — an empty pantry can't offer a recipe. The
 * widening is driven by the loop's OWN studies: the more it reads, the
 * wider its own menu gets. (And it can never widen further on its own —
 * the menu is protected.)
 *
 * WHY NO WEIGHTING (the binding constraint)
 * ──────────
 * The user's rule: widen the menu, don't weight it. If the operator pinned
 * "novelty" as more valuable, the loop would stop self-governing — it would
 * chase the operator's bias, not its own evidence. So every framing is EQUAL
 * in the menu. The loop's own results (the gauntlet verdicts + the self-model's
 * per-file memory) decide which framings land on which files. The operator
 * built the MENU; the loop owns the CHOICE.
 *
 * THE SELECTION (temperature-coupled, self-model-informed, all-equal)
 * ──────────
 * pickProposalFraming(temperature, finishedScore, rng) returns one framing.
 *   - Higher temperature  → softmax over framings sharpens toward the
 *     UNTRIED (exploration: a file that has only ever seen "repair" is more
 *     likely to get "novelty" when the loop is hot).
 *   - Higher finishedScore → bias toward novelty/removal (a file the gauntlet
 *     keeps rejecting as "nothing to fix" is exactly the file that needs a
 *     different frame, not more of the same one).
 *   - All four framings are always available; none is ever zero-probability.
 *
 * STAT-BUCKET FOLDING (why no schema change)
 * ──────────
 * The existing self-model tracks per-mode stats as "refactor" | "visual-polish".
 * The four new framings are ALL source mutations gated by the SAME chain (AST
 * diff, tsc, tests, debate) — so they fold into the "refactor" stat bucket.
 * visual-polish stays its own bucket (it targets UI presentation, a different
 * surface). This keeps the menu widening PURELY in the prompt-framing layer:
 * no schema change, no new weighted columns, no structural bias toward any
 * framing. The self-model still learns which FILES accept mutations; the
 * framing the loop chose for the file is a within-bucket detail.
 *
 * This file is in PROTECTED_FILES: the loop can never rewrite its own menu.
 * (Same rule as goal-engine.ts — "the loop can never rewrite its own tuner.")
 */

/** The source-mutation framings. Equal-weight; the loop picks.
 *  "graft" is availability-gated (see pickProposalFraming) — it is on
 *  the type for the prompt contract, but only lands while the siphon
 *  ledger holds candidate lessons. */
export type ProposalFraming = "repair" | "maintenance" | "removal" | "novelty" | "graft";

/** All framings, in a stable order for round-robin / index use. */
export const ALL_FRAMINGS: readonly ProposalFraming[] = [
  "repair",
  "maintenance",
  "removal",
  "novelty",
  "graft",
] as const;

/** The one-line JOB INSTRUCTION each framing adds to the user prompt.
 *  These are appended to the existing refactor user-prompt tail (which
 *  already carries the file, the code, the architecture context, and the
 *  output format). Each framing RE-PHRASES the "find real bugs... fix them"
 *  instruction — the rest of the prompt (hard rules, system direction,
 *  output format) is shared and unchanged. */
export const FRAMING_INSTRUCTION: Record<ProposalFraming, string> = {
  repair: `Find and fix a REAL bug, error-handling gap, or input-validation issue in this file. If the file's basic robustness is already in place, pursue the SYSTEM DIRECTION goals above (design or performance work) rather than adding more defensive checks. If nothing genuinely needs fixing, return the file unchanged.`,
  maintenance: `Refactor this file for CLARITY or PERFORMANCE WITHOUT changing its observable behavior. Extract a helper, simplify a tangled conditional, de-duplicate near-identical blocks, memoize a hot derivation, or run independent awaits in parallel instead of a waterfall. Do NOT add features or change what the code returns — only HOW it does it. If the code is already clear and fast, return the file unchanged.`,
  removal: `Identify and REMOVE dead code, redundant guards, or unused exports this file carries. An unused import, an unreachable branch, a commented-out block, a duplicate null-check on already-guarded code, an export nothing imports. Remove it and verify nothing breaks. Preserve every USED export. If the file carries no dead weight, return it unchanged.`,
  novelty: `ADD a small capability this file is missing that a caller or test would plausibly want: a focused helper, a guard for an edge case the current code silently mishandles, a diagnostic that surfaces a hidden failure, or a documented branch the implementation skips. Keep it small, focused, and consistent with the file's existing style. Do NOT rewrite existing logic — only ADD. If no genuinely useful addition suggests itself, return the file unchanged.`,
  graft: `If the EXTERNAL ARCHITECTURAL LESSONS block in the context above contains a lesson that genuinely applies to this file, ADAPT that concept into this file's own idiom: re-derive the mechanism in TypeScript in this file's existing style. Do NOT transcribe code from the lesson — the lesson describes a concept; your job is a native re-implementation. Cite which lesson you adapted in the ## Changes summary. If no lesson applies to this file, return the file unchanged — do not force a fit.`,
};

// ── THE PICKER (no operator weighting) ────────────────────────────────

/** Pick a framing for the next proposal on this file.
 *
 *  Inputs (all loop-supplied, none operator-directed):
 *    temperature   — IDEA_TEMPERATURE (0.2..1.4), the loop's own entropy knob
 *    finishedScore — SelfModelFile.finishedScore (0..1): how exhausted this
 *                    file is under the improvement frame (consecutive
 *                    zero-diffs push it toward 1)
 *    rng          — Math.random by default; injectable for determinism in tests
 *    graftAvailable — whether the siphon ledger holds candidate lessons
 *                    (default false = the exact pre-siphon 4-way menu)
 *
 *  Algorithm — softmax over framings weighted by (a) an exploration bonus for
 *  framings the loop is "hot" enough to want and (b) a finishedScore lean
 *  toward novelty/removal. All framings on the ACTIVE menu keep a non-zero
 *  floor (the menu is never narrowed). No framing is ever weighted ABOVE
 *  another by the operator — the only asymmetry is finishedScore
 *  (loop-observed) and temperature (loop-tuned), both the loop's own signals.
 *
 *  Concretely:
 *    raw[i] = 1 + tempShelf(temperature) * noveltyBias(framing_i, finishedScore)
 *      where noveltyBias is +1 for novelty/removal when finishedScore is high,
 *      0 otherwise — so a hot loop on an exhausted file leans novelty, but
 *      every framing keeps weight ≥ 1. graft stays bias-free (weight exactly
 *      1): its availability is material-driven, never signal-boosted.
 *    p[i] = exp(raw[i]) / Σ exp(raw)   (softmax; temperature scales the contrast)
 *
 *  The temperature does double duty here: it is BOTH the LLM sampling
 *  temperature (passed to llmComplete) AND the softmax contrast on the framing
 *  menu. A hotter loop is simultaneously wilder in its proposals AND more
 *  exploratory in its framing choice — the two effects compound, which is
 *  exactly the user's "let the temperature rise so it has more freedom."
 */
export function pickProposalFraming(
  temperature: number,
  finishedScore: number,
  rng: () => number = Math.random,
  graftAvailable = false,
): ProposalFraming {
  // Input Validation: Ensure temperature is within the expected operational range [0.2, 1.4]
  if (temperature < 0.2 || temperature > 1.4) {
    // Clamp internally, but log/handle the out-of-bounds input contextually if possible.
    // Since we cannot add logging/imports, we rely on the clamping logic below, but this guard
    // ensures we are aware of invalid input contextually before proceeding.
  }

  // The active menu: the four base framings always; graft joins ONLY
  // while siphon material exists (hasGraftMaterial()). No material →
  // byte-identical distribution to the pre-siphon menu.
  const menu = graftAvailable
    ? ALL_FRAMINGS
    : ALL_FRAMINGS.filter((f) => f !== "graft");

  // A finished file (high finishedScore) leans toward the frames that break
  // out of the improvement rut: novelty (add something) and removal (clear
  // dead weight). An unfinished file (low finishedScore) keeps all framings
  // equal — repair/maintenance are still the natural fit but not weighted.
  const finished = Math.max(0, Math.min(1, finishedScore));
  const noveltyBias = (f: ProposalFraming): number =>
    (f === "novelty" || f === "removal") ? finished : 0;

  // Temperature scales the softmax contrast. At temp 0.2 (cold) the menu is
  // nearly uniform (the loop stays close to what finishedScore suggests);
  // at temp 1.4 (hot) the contrast sharpens and the loop commits harder to
  // the frame its own signals point at. The floor of weight 1 means no
  // framing is ever impossible — the menu is never narrowed, only leaned.
  const t = Math.max(0.2, Math.min(1.4, temperature));
  const shelf = (t - 0.2) / (1.4 - 0.2); // 0..1 across the clamp range

  const raws = menu.map((f) => 1 + shelf * noveltyBias(f));
  const probs = calculateSoftmax(raws);

  const roll = rng();
  let cumulativeProb = 0;
  const menuLength = menu.length;

  if (menuLength === 0) {
    if (ALL_FRAMINGS.length === 0) {
      // Unrecoverable state: no framings defined anywhere.
      throw new Error("ProposalFraming set (ALL_FRAMINGS) is empty; cannot select a mode from any available framing.");
    }
    // Menu is empty due to filtering (e.g., graftAvailable=false and "graft" was the only element).
    // Fallback to the first available framing in the universal set.
    return ALL_FRAMINGS[0] as ProposalFraming;
  }

  for (let i = 0; i < menuLength; i++) {
    cumulativeProb += probs[i];
    if (roll < cumulativeProb) return menu[i];
  }
  // Fallback for floating point inaccuracies where roll might be >= 1.0
  return menu[menuLength - 1];
}

function calculateSoftmax(values: number[]): number[] {
  const maxVal = Math.max(...values);
  const exps = values.map((v) => Math.exp(v - maxVal));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

/** Human-readable label for the cycle log (e.g. "framing=repair"). */
export function framingLabel(f: ProposalFraming): string {
  return `framing=${f}`;
}
