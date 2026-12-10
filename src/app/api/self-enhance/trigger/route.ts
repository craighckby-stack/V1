import { NextResponse } from "next/server";
import { workerFetch, ensureWorkerRunning } from "@/lib/pipeline/autonomous/loop-worker-client";
import { assertRouteCooldown } from "@/lib/pipeline/autonomous/route-cooldown";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/self-enhance/trigger
 *
 * Fires one self-enhancement cycle. Guarded by a per-route cooldown so a
 * double-click (or a retry storm) doesn't race two cycles into the
 * runtime before it flips to "running" — the guard returns 429 +
 * Retry-After for the second request within the cooldown window. The
 * window is intentionally short (5s): long enough to absorb an
 * accidental double-click, short enough that a deliberate re-trigger
 * after a real failure isn't blocked.
 *
 * The cooldown stays HERE (the edge) — the cycle itself runs in the
 * worker, and a runCycle call legitimately takes minutes (LLM + gate
 * chain + sandbox tests), so the proxy timeout is generous.
 */
const COOLDOWN_MS = 5_000;

export async function POST() {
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
  
  // Return the status code from the worker response (r.status) if available, 
  // otherwise default to 200 if r.ok is true, ensuring status consistency.
  const status = r.status ?? (r.ok ? 200 : 500);
  return NextResponse.json(r.data, { status: status });
}