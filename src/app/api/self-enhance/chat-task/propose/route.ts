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
    if (err instanceof Error) {
      console.error("[api/self-enhance/chat-task/propose]", err.message, err.stack);
    } else {
      console.error("[api/self-enhance/chat-task/propose]", "An unknown error occurred during request processing.", err);
    }
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}