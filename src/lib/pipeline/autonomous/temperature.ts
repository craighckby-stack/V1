/**
 * TEMPERATURE — the stage-graded entropy knob for the proposal LLM call.
 * (operator, 2026-11-30 — the user's "let the temperature rise on the loop
 * idea at certain places, and the rest of the system catches mistakes"
 * directive, applied AFTER the 5 hardening items landed and the loop ran a
 * green ok:true cycle.)
 *
 * WHY A SEPARATE MODULE
 * ─────────────────────
 * The loop already had an A/B meta-tuner that optimizes knobs by pass-rate.
 * Temperature is the one knob where pass-rate is the WRONG objective:
 * raising it may LOWER pass-rate (wilder proposals fail the gauntlet more)
 * yet produce exactly the novelty the loop needs to break out of a 3,000-
 * cycle conservative rut. A pass-rate A/B would reject every temperature
 * rise by construction. So IDEA_TEMPERATURE is marked tuneBy:"stagnation"
 * in TUNABLES — the A/B tuner skips it, and a run-streak thermostat in
 * loop-state.ts cmdRecordRun drives it instead:
 *
 *   consecutiveFailures >= STAGNATION_TRIGGER  →  +step  (stuck → freedom)
 *   consecutiveSuccesses >= 1                  →  -step  (winning → settle)
 *   clamped to [min, max]                       the shell (gauntlet,
 *   rollback, scars) catches the wilder attempts
 *
 * STAGE-GRADING (the "certain places" part)
 * ──────────────
 * Not every LLM call in the loop is the idea stage. Three call sites in
 * self-enhance-loop.ts:
 *   #1 test-writer (ratchet characterization)  →  COLD, fixed 0.2 (precision)
 *   #2 enhance/refactor PROPOSAL               →  HOT, this knob (the idea)
 *   #3 schema mutation                         →  COLD, fixed 0.2 (high stakes)
 * Only #2 reads getIdeaTemperature(). The gates run no LLM at all (they are
 * deterministic: AST diff, tsc, bun:test, debate verdict). So "temperature
 * rises at the idea stage and the rest of the system stays precise" is
 * literally what the call-site wiring implements.
 *
 * AUTONOMY (the operator's binding constraint)
 * ─────────
 * This module is the MECHANISM (operator-built, protected — the loop can
 * never rewrite its own temperature reader). The VALUE is the loop's:
 * IDEA_TEMPERATURE is a MetaParam row the loop's own run-streak updates,
 * restored across runs via the loop-state flush. The loop is not TOLD to
 * be more creative; it is HANDED a knob that its own results move. That is
 * the difference between a directive and a thermostat.
 *
 * This file is in PROTECTED_FILES: the loop can never edit its own
 * temperature reader. The tune WRITE lives in loop-state.ts (also
 * protected) next to the streak upsert.
 */

import { getMetaFloat } from "./meta-params";

/** The seed the proposal call site falls back to on any read failure.
 *  0.4 is the conservative regime that ran 3,000+ cycles — a safe floor
 *  that never makes the loop COLDER than its baseline, only freer. */
export const IDEA_TEMPERATURE_SEED = 0.4;

/** The maximum temperature allowed for the proposal LLM call. */
export const IDEA_TEMPERATURE_MAX = 1.0;

/** Returns the defined operational range for IDEA_TEMPERATURE. */
export function getTemperatureRange(): [number, number] {
  return [IDEA_TEMPERATURE_SEED, IDEA_TEMPERATURE_MAX];
}

/** Checks if a given temperature value falls within the defined operational range. */
export function isTemperatureInRange(temperature: number): boolean {
  const [min, max] = getTemperatureRange();
  if (!Number.isFinite(temperature)) {
    return false;
  }
  return temperature >= min && temperature <= max;
}

/** Read the loop's current idea-stage temperature. Resolves through the
 *  meta-params cache → DB row → seed. Never throws — a temperature read
 *  failure must never fail a cycle (the call site gets the seed and the
 *  loop runs exactly as it did before this module existed).
 *
 *  Called at self-enhance-loop.ts proposal call site #2. The value is
 *  constant within a run (the thermostat writes it once per run, in
 *  cmdRecordRun) so the cache hit is free after the first proposal. */
export async function getIdeaTemperature(): Promise<number> {
  return getMetaFloat("IDEA_TEMPERATURE", IDEA_TEMPERATURE_SEED);
}