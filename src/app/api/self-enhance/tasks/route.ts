import { NextResponse } from "next/server";
import { listTasks, getQueueStats } from "@/lib/pipeline/autonomous/self-task-generator";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const statusRaw = url.searchParams.get("status");
    const status = statusRaw && statusRaw.trim() !== "" ? statusRaw.trim() : undefined;

    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw !== null && !isNaN(Number(limitRaw))
      ? Math.min(100, Math.max(1, Math.round(Number(limitRaw))))
      : 30;

    const [tasks, queue] = await Promise.all([listTasks(status, limit), getQueueStats()]);
    return NextResponse.json({ tasks, queue });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "An unknown error occurred during task retrieval.";
    return NextResponse.json(
      { tasks: [], queue: null, error: `Failed to retrieve tasks or queue stats: ${errorMessage}` },
      { status: 500 }
    );
  }
}