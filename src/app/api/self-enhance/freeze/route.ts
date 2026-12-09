import { NextResponse } from "next/server";
import { workerFetch } from "@/lib/pipeline/autonomous/loop-worker-client";
import {
  markMutationFrozen,
  readMutationFreezeState,
} from "@/lib/pipeline/autonomous/mutation-freeze";
import { markSelfEnhanceArmed } from "@/lib/pipeline/autonomous/self-enhance-armed-state";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/self-enhance/freeze   body: { frozen: boolean, pin?: string, reason?: string }
 *
 * The operator's "stop evolving, hold this state" lock.
 *
 *   { frozen: true }  — LOCK the system. No PIN required: locking down is
 *                       the SAFE direction (the mutation machinery refuses;
 *                       dashboard, ingest, oracle, and health monitoring all
 *                       keep operating). Also clears the armed tier so a
 *                       future unfreeze + reboot starts from an explicit
 *                       [START], never a surprise auto-start, and asks the
 *                       worker to stand its continuous loop down gracefully.
 *
 *   { frozen: false } — UNLOCK. PINLESS (operator, 2026-12-08): the last
 *                       remaining PIN (the old operator/unlock PIN) was
 *                       retired from the dangerous-direction transitions.
 *                       It protected nothing the gate chain doesn't
 *                       already protect — the loop can read process.env,
 *                       the dashboard is not public, and every mutation
 *                       still passes mutation-guard → structural → AST →
 *                       secret-scan → sandboxed tests → typecheck → debate
 *                       regardless of freeze state. What the PIN DID cost
 *                       was a real deadlock class: lose the secret (the
 *                       2026-12-06 .env rewrite) while frozen = system
 *                       stuck until manual intervention. Resuming after a
 *                       pause is now a deliberate one-click confirm in the
 *                       UI, symmetric with freeze. A stale `pin` field in
 *                       the body is accepted and ignored (old payloads
 *                       and bookmarks keep working).
 *
 * The persisted tier (.git/info/loop-mutation-freeze.json) is wipe-proof
 * (never committed, survives restarts and sandbox rollbacks) and is read
 * LIVE by every guard in both the server and the worker — the lock lands
 * instantly, mid-cycle included.
 */
export async function POST(req: Request) {
  try {
    let body: { frozen?: unknown; pin?: unknown; reason?: unknown } = {};
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { ok: false, error: "Invalid JSON in request body" },
        { status: 400 }
      );
    }

    // A legacy `pin` field in the body is accepted and ignored (dropped
    // by destructuring — old payloads and bookmarks keep working).
    const { frozen, reason } = body;
    if (typeof frozen !== "boolean") {
      return NextResponse.json(
        { ok: false, error: "'frozen' must be a boolean (true = lock, false = unlock)" },
        { status: 400 }
      );
    }
    const reasonStr = typeof reason === "string" ? reason.trim() : "";

    // ── UNFREEZE: PINless (operator, 2026-12-08) ───────────────────
    // The last PIN in the system was retired from this transition. A
    // stale `pin` field from old UI payloads is accepted and dropped
    // (same contract as the unlock route's legacy pin). Resuming is a
    // deliberate one-click confirm in the UI; the real safety is the
    // gate chain every mutation passes, which no freeze ever touched.
    if (!frozen) {
      markMutationFrozen(false, "operator-unfreeze", reasonStr || undefined);
      console.log("[FREEZE] mutation freeze lifted by operator");
      return NextResponse.json({
        ok: true,
        frozen: false,
        message:
          "Mutation freeze lifted — press [START] to run the self-enhancement loop again (arming is explicit after a freeze).",
      });
    }

    // ── FREEZE: no PIN (safe direction) ────────────────────────────────
    markMutationFrozen(
      true,
      "operator-freeze",
      reasonStr || "operator locked the system in its current state"
    );
    // Clear the armed tier too: a frozen system must not carry a stale
    // armed:true that an unfreeze + reboot would silently act on. After
    // an unfreeze the loop starts only via an explicit [START].
    markSelfEnhanceArmed(false, "operator-stop");

    // Ask the worker to stand down gracefully (run-token bump — an
    // in-flight cycle bails at its next checkpoint; the freeze guards at
    // the write points catch anything already past one). Best-effort: if
    // the worker is unreachable nothing is running in it, and the file
    // tier alone holds the lock.
    const stopRes = await workerFetch("/stop", {
      method: "POST",
      timeoutMs: 8000,
    }).catch(() => null);

    const state = readMutationFreezeState();
    console.log(
      `[FREEZE] mutation freeze ENGAGED${stopRes?.ok ? " — worker loop stood down" : " — worker unreachable or already stopped (file tier holds the lock)"}`
    );
    return NextResponse.json({
      ok: true,
      frozen: true,
      stopped: stopRes?.ok === true,
      at: state?.at,
      message:
        "MUTATION FREEZE engaged — the system is locked in its current state. Code, commits, and pushes are refused everywhere; the dashboard, ingest, oracle feed, and health monitoring keep operating. Unfreeze is one click ([UNFREEZE] → confirm).",
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/freeze]", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
