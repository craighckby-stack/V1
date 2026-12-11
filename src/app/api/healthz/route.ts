import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET (and HEAD) /api/healthz
 *
 * Minimal, dependency-free health probe for the platform's preview
 * edge. Some edge proxies / load balancers probe a fixed health path
 * before they consider a backend "up" — and this chat's preview has
 * been stuck showing "temporarily down" even while the app verifiably
 * serves 200s on / and /api/*. This endpoint gives any prober a
 * dead-simple, always-200, zero-dependency target.
 *
 * It deliberately does NOT touch the DB, the LLM gate, or the loop —
 * a health probe must answer even when subsystems are degraded.
 *
 * It also exposes one config fact that is itself zero-subsystem:
 * `mutationGate.configured` — whether `process.env.LOOP_API_KEY` is
 * set. When that env var is unset the middleware fails CLOSED
 * (operator hardening 2026-11-23: every mutating request gets a 503,
 * the gate locks rather than opens) — ApiUnlock fetches this field on
 * mount to decide whether the "API KEY NOT SET — MUTATIONS LOCKED"
 * hint is truthful. Reading an env var is not a "subsystem" — the
 * answer is a static fact about the server's environment, so the
 * healthz still answers when everything else is degraded.
 *
 * `provenanceLedger` (operator hardening 2026-12-04) reports whether
 * the ProvenanceEvent Prisma delegate is generated — a memory-only
 * property lookup with no DB roundtrip. It is loaded via dynamic
 * import inside a try/catch so a broken ledger module can never take
 * the probe down: the field degrades to "unavailable" instead.
 */
async function provenanceLedgerStatus(): Promise<"ready" | "unavailable"> {
  try {
    const { provenanceAvailable } = await import("@/lib/pipeline/autonomous/provenance-ledger");
    return (await provenanceAvailable()) ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

export async function getHealthStatus(): Promise<{ ok: boolean; ts: string; service: string; mutationGate: { configured: boolean }; provenanceLedger: "ready" | "unavailable" }> {
    const ledgerStatus = await provenanceLedgerStatus();
    return {
        ok: true,
        ts: new Date().toISOString(),
        service: "loop",
        mutationGate: { configured: !!process.env.LOOP_API_KEY },
        provenanceLedger: ledgerStatus,
    };
}

export async function GET() {
  const ledgerStatusPromise = provenanceLedgerStatus();
  
  const payload = {
    ok: true,
    ts: new Date().toISOString(),
    service: "loop",
    mutationGate: { configured: !!process.env.LOOP_API_KEY },
    provenanceLedger: await ledgerStatusPromise,
  };

  return NextResponse.json(payload, {
    status: 200,
    headers: {
      "Cache-Control": "no-store, must-revalidate",
    },
  });
}

export async function HEAD() {
  return new Response(null, {
    status: 200,
    headers: {
      "Cache-Control": "no-store, must-revalidate",
    },
  });
}