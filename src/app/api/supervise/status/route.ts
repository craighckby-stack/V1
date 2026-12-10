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
    
    if (!status) {
        // Handle case where status retrieval succeeds but returns falsy data (e.g., null, undefined)
        return NextResponse.json(
            {
                ok: false,
                error: "Supervisor status is unavailable",
                detail: "Supervisor returned no status data.",
            },
            { status: 503 }
        );
    }
    
    return NextResponse.json(status);
  } catch (err) {
    // Ensure err is an Error object before accessing properties
    const error = err instanceof Error ? err : new Error("An unknown error occurred during supervisor status retrieval.");
    
    // audit 2026-12-10: full detail server-side, sanitized detail field
    // Log with context to aid debugging the specific failure point.
    console.error(`[api/supervise/status] Failed to retrieve supervisor status. Error: ${error.message}`, error);
    
    return NextResponse.json(
      {
        ok: false,
        error: "Failed to retrieve supervisor status",
        detail: error.message.includes("Supervisor module did not export a callable getSupervisorStatus function.") 
          ? "Configuration error in supervisor module" 
          : "internal error — see server log",
      },
      { status: 503 }
    );
  }
}