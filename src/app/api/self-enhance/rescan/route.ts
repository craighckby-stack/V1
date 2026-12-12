import { NextResponse } from "next/server";
import { workerFetch, ensureWorkerRunning } from "@/lib/pipeline/autonomous/loop-worker-client";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST() {
  const alive = await ensureWorkerRunning();
  if (!alive) {
    return NextResponse.json(
      { ok: false, error: "Loop worker unreachable — rescan not performed." },
      { status: 503 }
    );
  }
  const r = await workerFetch("/rescan", { method: "POST", timeoutMs: 30000 });
  
  if (!r || !r.ok) {
    // Check for response object existence and status, not just r.ok
    const errorMessage = r?.status ? `Worker rescan failed with status ${r.status}` : "Worker rescan failed due to network/fetch error.";
    return NextResponse.json(
      { ok: false, error: errorMessage },
      { status: r?.status || 502 } // Use actual status if available, default to 502
    );
  }
  
  if (!r.data) {
    // Handle case where response is OK but data payload is missing
    return NextResponse.json(
      { ok: false, error: "Worker rescan succeeded but returned no data payload." },
      { status: 502 }
    );
  }
  
  return NextResponse.json(r.data);
}