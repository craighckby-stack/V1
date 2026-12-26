import { NextResponse } from "next/server";
import { workerFetch, ensureWorkerRunning } from "@/lib/pipeline/autonomous/loop-worker-client";
import { assertRouteCooldown } from "@/lib/pipeline/autonomous/route-cooldown";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const COOLDOWN_MS = 5_000;

export async function POST() {
  try {
    const cd = assertRouteCooldown("/api/self-enhance/trigger", COOLDOWN_MS);
    if (!cd.ok) {
      return NextResponse.json(
        { error: `Trigger cooldown active — a cycle was just fired. Retry in ${cd.retryAfterMs}s.`, cooldownSeconds: cd.retryAfterMs },
        { status: 429, headers: { "Retry-After": String(cd.retryAfterMs), "X-RateLimit-Protection": "enabled" } }
      );
    }
    const alive = await ensureWorkerRunning();
    if (!alive) {
      return NextResponse.json(
        { error: "Loop worker unreachable — cycle not fired." },
        { status: 503 }
      );
    }
    const r = await workerFetch("/trigger", { method: "POST", timeoutMs: 900_000 });
    if (!r || r.data === null) {
      return NextResponse.json(
        { error: "Worker unreachable mid-cycle — the cycle may still be running in the worker; check status." },
        { status: 502 }
      );
    }
    const status = r.status ?? (r.ok ? 200 : 500);
    return NextResponse.json(r.data, { status: status });
  } catch (e) {
    console.error("POST /api/self-enhance/trigger error:", e);
    return NextResponse.json(
      { error: "Internal server error while processing trigger request." },
      { status: 500 }
    );
  }
}