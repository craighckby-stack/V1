import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

async function getSupervisorStatusData() {
  const supervisorModule = await import("@/lib/supervise/supervisor");
  const getSupervisorStatus = supervisorModule.getSupervisorStatus;

  if (typeof getSupervisorStatus !== 'function') {
    throw new Error("Supervisor module did not export a callable getSupervisorStatus function.");
  }

  const status = await getSupervisorStatus();
  
  if (!status) {
    // Handle case where status retrieval succeeds but returns falsy data (e.g., null, undefined)
    return { ok: false, error: "Supervisor status is unavailable", detail: "Supervisor returned no status data." };
  }
  
  return status;
}

export async function GET() {
  try {
    const status = await getSupervisorStatusData();
    
    if (typeof status === 'object' && status !== null && 'ok' in status && status.ok === false) {
        // Status retrieval succeeded but reported unavailability (falsy data case handled in helper)
        return NextResponse.json(status, { status: 503 });
    }
    
    // Assume status is the successful data object if it passed the check above
    return NextResponse.json(status);
  } catch (err) {
    // Ensure err is an Error object before accessing properties
    const error = err instanceof Error ? err : new Error("An unknown error occurred during supervisor status retrieval.");
    
    // audit 2026-12-10: full detail server-side, sanitized detail field
    // Log with context to aid debugging the specific failure point.
    console.error(`[api/supervise/status] Failed to retrieve supervisor status. Error: ${error.message}`, error);
    
    const isConfigError = error.message.includes("Supervisor module did not export a callable getSupervisorStatus function.");

    return NextResponse.json(
      {
        ok: false,
        error: "Failed to retrieve supervisor status",
        detail: isConfigError 
          ? "Configuration error in supervisor module" 
          : "internal error — see server log",
      },
      { status: 503 }
    );
  }
}