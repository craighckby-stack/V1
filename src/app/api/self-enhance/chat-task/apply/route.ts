import { NextResponse } from "next/server";
import { applyTaskPlan, type ChatTaskPlan } from "@/lib/pipeline/autonomous/chat-task";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/self-enhance/chat-task/apply
 * Body: ChatTaskPlan (the plan the user approved)
 *
 * Applies the plan: for each file, asks the LLM to generate the new content,
 * writes it, typechecks the whole project, reverts if it fails, commits and
 * pushes if it succeeds.
 */
export async function POST(req: Request) {
  try {
    // audit 2026-12-09: dereferencing plan.files BEFORE checking it exists
    // turned a malformed body ({"ok":true} with no files) into a TypeError
    // → 500 with raw internal text. Array.isArray guard → honest 400. (The
    // callee applyTaskPlan already handles a missing files array gracefully;
    // this pre-check is just the status-class fix.)
    const plan = (await req.json().catch(() => null)) as ChatTaskPlan | null;
    if (!plan || !plan.ok || !Array.isArray(plan.files) || plan.files.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Invalid or empty plan" },
        { status: 400 }
      );
    }

    const result = await applyTaskPlan(plan);
    return NextResponse.json(result);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client
    // (applyTaskPlan drives the LLM + fs + git — raw text carried internals).
    console.error("[api/self-enhance/chat-task/apply]", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
