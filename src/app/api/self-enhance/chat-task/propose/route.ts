import { NextResponse } from "next/server";
import { proposeTaskPlan } from "@/lib/pipeline/autonomous/chat-task";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/self-enhance/chat-task/propose
 * Body: { goal: string }
 *
 * Takes a user's goal in plain English, gathers codebase context, and asks
 * the LLM to propose a plan (which files to change, why). Does NOT modify
 * anything — returns the plan for user approval.
 */
export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope ({ ok:false, error }) instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as { goal?: string } | null;
    if (!body || !body.goal || !body.goal.trim()) {
      return NextResponse.json(
        { ok: false, error: "A goal is required" },
        { status: 400 }
      );
    }

    const plan = await proposeTaskPlan(body.goal.trim());
    return NextResponse.json(plan);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client
    // (the raw text used to leak LLM-provider and internal stack details).
    console.error("[api/self-enhance/chat-task/propose]", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
