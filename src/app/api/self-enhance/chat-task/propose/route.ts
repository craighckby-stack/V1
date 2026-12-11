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
    const body = await req.json();
    const goal = (body as { goal?: string })?.goal?.trim();

    if (!goal) {
      return NextResponse.json(
        { ok: false, error: "A goal is required" },
        { status: 400 }
      );
    }

    const plan = await proposeTaskPlan(goal);
    return NextResponse.json(plan);
  } catch (err) {
    if (err instanceof SyntaxError) {
      // Handle JSON parsing errors specifically
      return NextResponse.json(
        { ok: false, error: "Invalid JSON format in request body" },
        { status: 400 }
      );
    }
    // audit 2026-12-10: full detail server-side, fixed message to the client
    // (the raw text used to leak LLM-provider and internal stack details).
    const error = err instanceof Error ? err : new Error("An unknown error occurred during task proposal.");
    console.error("[api/self-enhance/chat-task/propose]", error);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json({ ok: true, message: "Task proposal endpoint is operational." }, { status: 200 });
}