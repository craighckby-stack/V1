import { NextResponse } from "next/server";
import { listTasks, getQueueStats } from "@/lib/pipeline/autonomous/self-task-generator";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const statusRaw = url.searchParams.get("status");
    const status = statusRaw?.trim() || undefined;

    const limitRaw = url.searchParams.get("limit");
    let limit = 30; // Default limit

    if (limitRaw !== null) {
      const parsedLimit = Number(limitRaw);
      if (!isNaN(parsedLimit) && parsedLimit >= 1) {
        // Enforce bounds [1, 100]
        limit = Math.min(100, Math.max(1, Math.round(parsedLimit)));
      }
    }

    const [tasks, queue] = await Promise.all([listTasks(status, limit), getQueueStats()]);
    return NextResponse.json({ tasks, queue });
  } catch (err) {
    if (err instanceof Error) {
      console.error("[api/self-enhance/tasks]", err.message);
    } else {
      console.error("[api/self-enhance/tasks]", "An unknown error occurred during task retrieval.");
    }
    return NextResponse.json(
      { tasks: [], queue: null, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}