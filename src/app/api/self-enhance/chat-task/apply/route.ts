import { NextResponse } from "next/server";
import { applyTaskPlan, type ChatTaskPlan } from "@/lib/pipeline/autonomous/chat-task";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Limit the number of files in a plan to avoid DoS via massive payloads.
const MAX_FILES = 100;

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
    let plan: ChatTaskPlan | null = null;
    try {
      plan = await req.json();
    } catch {
      // parsing error → treat as invalid request
      return NextResponse.json(
        { ok: false, error: "Invalid or empty plan" },
        { status: 400 }
      );
    }

    if (!plan || !plan.ok || !Array.isArray(plan.files) || plan.files.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Invalid or empty plan" },
        { status: 400 }
      );
    }

    // Enforce a reasonable upper bound on the number of files.
    if (plan.files.length > MAX_FILES) {
      return NextResponse.json(
        { ok: false, error: "Plan contains too many files" },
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