/**
 * Target-mode run API — ONE gated mutation attempt per call.
 *
 * Guards:
 *   - middleware.ts x-loop-key gate (mutating verb)
 *   - route cooldown: 15s min interval (route-cooldown, same pattern as
 *     the self-loop trigger route) so hammering cannot spam GitHub or
 *     the LLM provider
 *   - operator touch: marked on every run (the operator is present and
 *     driving — this feeds the dead-man's-switch clock)
 *   - safe-mode (duress) checked inside the runner itself
 *
 * Body: { dryRun?: boolean, landOnMain?: boolean }
 *   - dryRun runs the FULL gate chain and reports the would-be branch,
 *     but never creates anything on GitHub.
 *   - landOnMain commits the survivor directly to the base ref (main)
 *     instead of an isolated loop-t-NN branch. Opt-in; default is the
 *     safe, reviewable, reversible isolated branch.
 */

import { NextResponse } from "next/server";
import { runTargetMutation } from "@/lib/pipeline/target/target-runner";
import { assertRouteCooldown } from "@/lib/pipeline/autonomous/route-cooldown";
import { markOperatorTouch } from "@/lib/pipeline/autonomous/operator-touch";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// A full attempt (probes + LLM + debate) can take a couple of minutes.
export const maxDuration = 300;

const SUCCESS_STATUS = 200;
const CLIENT_ERROR_STATUS = 422;
const TARGET_RUN_COOLDOWN_MS = 15_000;

export async function POST(req: Request) {
  const cd = assertRouteCooldown("/api/target/run", TARGET_RUN_COOLDOWN_MS);
  if (!cd.ok) {
    return NextResponse.json(
      { ok: false, error: `target run is cooling down — retry in ${cd.retryAfterMs}s` },
      { status: 429, headers: { "Retry-After": String(cd.retryAfterMs) } }
    );
  }

  let dryRun = false;
  let landOnMain = false;

  try {
    const body = await req.json();
    // Input validation: ensure flags are strictly boolean if provided
    dryRun = body?.dryRun === true;
    landOnMain = body?.landOnMain === true;
  } catch (error) {
    // Handle JSON parsing errors explicitly. Default flags (dryRun=false, landOnMain=false) are already set.
    console.error("Failed to parse request body for target run:", error instanceof Error ? error.message : "Unknown error during JSON parsing");
  }

  // The operator is present and driving — refresh the dead-man's clock.
  // Sync + non-throwing by contract (operator-touch.ts).
  markOperatorTouch("target-mode");

  const result = await runTargetMutation({ dryRun, landOnMain });
  
  // Ensure result object is valid before accessing 'ok' to prevent crashes if runTargetMutation returns an unexpected structure.
  const status = (result && typeof result === 'object' && 'ok' in result && result.ok ? SUCCESS_STATUS : CLIENT_ERROR_STATUS);
  
  return NextResponse.json(result, { status });
}