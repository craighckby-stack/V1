/**
 * GET /api/supervise/status — read-only snapshot of the in-app
 * supervisor (probe state per target, memguard readings, dead-man feed,
 * db-tier backups, recent events).
 *
 * Replaces the old dev-watchdog's :3005/health surface (retired
 * 2026-12-04 — the supervisor consolidation moved that service into the
 * server process). GET passes the mutation gate by design (middleware
 * gates only POST/PUT/PATCH/DELETE), matching /api/healthz and the
 * other read-only status proxies.
 */

import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    // Dynamic import: reading the status must never be the thing that
    // boots the supervisor (instrumentation owns the boot), and a
    // supervisor module error must degrade this route, not the server.
    const { getSupervisorStatus } = await import("@/lib/supervise/supervisor");
    return NextResponse.json(getSupervisorStatus());
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: "supervisor status unavailable",
        detail: err instanceof Error ? err.message : String(err),
      },
      { status: 503 }
    );
  }
}
