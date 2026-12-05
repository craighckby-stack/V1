import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    // Dynamic import: reading the status must never be the thing that
    // boots the supervisor (instrumentation owns the boot), and a
    // supervisor module error must degrade this route, not the server.
    const supervisorModule = await import("@/lib/supervise/supervisor");
    const getSupervisorStatus = supervisorModule.getSupervisorStatus;

    if (typeof getSupervisorStatus !== 'function') {
      throw new Error("Supervisor module did not export a callable getSupervisorStatus function.");
    }

    // Execute status retrieval
    const status = await getSupervisorStatus();
    return NextResponse.json(status);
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