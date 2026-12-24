import { NextResponse } from "next/server";
import {
  getLastExperimentRun,
  isExperimentRunning,
  runModelIndependenceExperiment,
} from "@/lib/pipeline/autonomous/model-independence";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 800;

/**
 * Retrieves the current experiment status, handling internal errors gracefully.
 * @returns {Promise<{ ok: boolean; running: boolean; run?: unknown }>} Status object.
 */
async function getExperimentStatus() {
  const running = isExperimentRunning();
  try {
    const run = await getLastExperimentRun();
    return {
      ok: true,
      running: running,
      run,
    };
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/model-independence:GET] Error retrieving experiment status:", err);
    // Return { ok: false } as per documentation when no run exists or on internal failure.
    return {
      ok: false,
      running: running,
      run: undefined,
    };
  }
}

/**
 * GET  /api/self-enhance/model-independence
 *   → the LAST completed run (per-process cache, falling back to the
 *     wipe-proof JSON at .git/info/loop-experiments/), or { ok: false }
 *     when no run exists yet. Flag `running` when a run is in flight.
 *
 * POST /api/self-enhance/model-independence?taskLimit=3
 *   → execute the experiment NOW: pick the loop's own recently FAILED
 *     SelfTasks, rebuild the loop's exact prompts (buildTaskPrompt), send
 *     each to every provider leg DIRECTLY (NVIDIA NIM / Gemini / Z.AI —
 *     no fallback chain, no shared gate), run each output through the
 *     IDENTICAL gate ladder as task-executor, and compare failure
 *     fingerprints across providers.
 *
 * Verdict semantics (Section 14 item 2 of the independent review):
 *   same failure class + fingerprint on every served leg
 *     → PROCESS-attributed (loop prompt/gate/task design; provider
 *       tuning would not change the outcome)
 *   divergent classes / a pass among failures
 *     → PROVIDER-attributed (per-provider tuning is warranted)
 *   every served leg passes where the loop failed
 *     → NOT-REPRODUCING (the COMPILE_ERROR mass is sampling variance
 *       and historical file-state, not a structural prompt bug)
 *
 * READ-ONLY vs the source tree: nothing is ever written back — the gate
 * ladder runs in memory exactly like the loop's own verification. The
 * only artifact is the result JSON under .git/info (wipe-proof tier).
 * One run at a time per process (409 on overlap). Provider unavailability
 * (Gemini's geo-block, 429s) is recorded per leg and EXCLUDED from
 * attribution — an unavailable provider is not a code fingerprint.
 */
export async function GET() {
  const status = await getExperimentStatus();
  
  if (status.ok) {
    return NextResponse.json({
      ok: true,
      running: status.running,
      run: status.run,
    });
  } else {
    return NextResponse.json(
      { ok: false, error: "Internal service error while fetching experiment status. Check server logs for details." },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  if (isExperimentRunning()) {
    return NextResponse.json(
      { ok: false, error: "An experiment run is already in flight — poll GET for the result." },
      { status: 409 }
    );
  }
  
  const url = new URL(request.url);
  const raw = url.searchParams.get("taskLimit");
  
  if (!raw) {
    return NextResponse.json(
      { ok: false, error: "Missing 'taskLimit'. Please provide a positive integer query parameter (e.g., ?taskLimit=3)." },
      { status: 400 }
    );
  }

  const n = Number.parseInt(raw, 10);
  
  // Input validation: taskLimit must be a finite, positive integer.
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    return NextResponse.json(
      { ok: false, error: "Invalid 'taskLimit'. Must be a positive integer." },
      { status: 400 }
    );
  }
  
  const taskLimit = n;
  
  try {
    const run = await runModelIndependenceExperiment({ taskLimit });
    return NextResponse.json({ ok: true, run });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/model-independence:POST] Error executing experiment:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to execute model independence experiment. Check server logs for details." },
      { status: 500 }
    );
  }
}