import { NextResponse } from "next/server";
import { workerFetch, ensureWorkerRunning } from "@/lib/pipeline/autonomous/loop-worker-client";
import { markSelfEnhanceArmed } from "@/lib/pipeline/autonomous/self-enhance-armed-state";
import { markOperatorTouch } from "@/lib/pipeline/autonomous/operator-touch";
import { isMutationFrozen } from "@/lib/pipeline/autonomous/mutation-freeze";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST() {
  // Operator mutation freeze — checked BEFORE the armed tier is written:
  // a frozen system must not accumulate a stale armed:true that a later
  // unfreeze + reboot would act on unexpectedly. [START] is refused with
  // the uniform notice; the operator unfreezes first (PIN).
  if (isMutationFrozen()) {
    return NextResponse.json(
      {
        started: false,
        frozen: true,
        error: "Mutation is currently frozen by operator command. Unfreeze via PIN first.",
      },
      { status: 423 }
    );
  }

  // Persist the armed intent FIRST (server-owned tier, unchanged semantics):
  // this is what makes [START] a ONE-TIME ritual — every subsequent process
  // boot re-arms from disk. Best-effort, never throws.
  markSelfEnhanceArmed(true, "operator-start");

  // Refresh the dead-man's switch — [START] is the canonical operator
  // gesture. The 24h auto-pause gate now counts from THIS press, so the
  // loop keeps running for the next day without another touch. Without
  // this, the boot auto-start (armed from disk) could fire after a long
  // operator absence and burn quota unattended.
  markOperatorTouch("operator-start");

  // The runtime lives in the worker. Self-heal it if it's down (a stopped
  // worker respawned here honors the armed:true we just persisted).
  const alive = await ensureWorkerRunning();
  if (!alive) {
    return NextResponse.json(
      {
        started: false,
        error:
          "Loop worker unreachable — armed state persisted; the loop will auto-start when the worker comes up.",
      },
      { status: 503 }
    );
  }

  const r = await workerFetch<{ started: boolean; alreadyRunning?: boolean }>(
    "/start",
    { method: "POST", timeoutMs: 10000 }
  );
  
  if (!r?.ok) {
    // Worker responded but with an error status code (e.g., 4xx, 5xx)
    return NextResponse.json(
      { started: false, error: "Worker did not accept the start command or returned an error status." },
      { status: r?.status || 502 }
    );
  }
  
  if (!r?.data || typeof r.data !== 'object') {
    // Worker responded OK but with invalid/non-object data payload
    return NextResponse.json(
      { started: false, error: "Worker returned a successful response but with invalid or missing data payload." },
      { status: 500 }
    );
  }

  if (!r.data.started) {
    return NextResponse.json(
      { started: false, error: "Worker did not accept the start command." },
      { status: 502 }
    );
  }

  // Preserve the exact response the UI has always rendered.
  return NextResponse.json({
    started: true,
    alreadyRunning: r.data.alreadyRunning === true,
    message: r.data.alreadyRunning
      ? "Continuous self-enhancement already running"
      : "Continuous self-enhancement started (armed state persisted — survives restarts)",
  });
}