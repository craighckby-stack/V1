import { NextResponse } from "next/server";
import { listTasks, getQueueStats } from "@/lib/pipeline/autonomous/self-task-generator";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const statusRaw = url.searchParams.get("status");
    const status = statusRaw?.trim();

    // status is OPTIONAL (listTasks' contract: undefined = all statuses).
    // The hard require-status 400 below was reverted 2026-12-12: it broke
    // all three consumers that legitimately omit it — the dashboard's 5s
    // queue-stats poll (page.tsx, "the queue stats come back regardless
    // of the limit" is the route's original design), the post-start
    // refresh, and oracle-task-feed-panel (all-statuses kind-filter).
    // Only an EXPLICITLY empty value (`?status=` / `?status=   `) is an
    // honest 400 — a caller that sends the param but no value almost
    // certainly has a param-building bug.
    if (statusRaw !== null && !status) {
      return NextResponse.json(
        { tasks: [], queue: null, error: "status parameter cannot be empty" },
        { status: 400 }
      );
    }

    const limitRaw = url.searchParams.get("limit");
    let limit = 30; // Default limit

    if (limitRaw !== null) {
      const parsedLimit = Number(limitRaw);
      if (!Number.isFinite(parsedLimit)) {
        return NextResponse.json(
          { tasks: [], queue: null, error: "limit parameter must be a number" },
          { status: 400 }
        );
      }
      const rounded = Math.round(parsedLimit);
      if (rounded < 1 || rounded > 100) {
        return NextResponse.json(
          { tasks: [], queue: null, error: "limit parameter must be a number between 1 and 100" },
          { status: 400 }
        );
      }
      limit = rounded;
    }

    const [tasks, queue] = await Promise.all([listTasks(status, limit), getQueueStats()]);
    return NextResponse.json({ tasks, queue });
  } catch (err) {
    if (err instanceof Error) {
      console.error("[api/self-enhance/tasks] Error retrieving tasks:", err.message);
      return NextResponse.json(
        { tasks: [], queue: null, error: "Internal server error during task retrieval. Check server logs for details." },
        { status: 500 }
      );
    } else {
      console.error("[api/self-enhance/tasks] An unknown non-Error object occurred during task retrieval.", err);
      return NextResponse.json(
        { tasks: [], queue: null, error: "Internal server error during task retrieval due to unexpected input." },
        { status: 500 }
      );
    }
  }
}