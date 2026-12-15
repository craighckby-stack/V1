import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

async function loadSupervisorModule() {
  try {
    const supervisorModule = await import("@/lib/supervise/supervisor");
    const getSupervisorStatus = supervisorModule.getSupervisorStatus;

    if (typeof getSupervisorStatus !== 'function') {
      throw new Error("Supervisor module did not export a callable getSupervisorStatus function.");
    }

    return getSupervisorStatus;
  } catch (err) {
    const error = err instanceof Error ? err : new Error("An unknown error occurred during supervisor status retrieval.");
    console.error(`[api/supervise/status] Failed to load supervisor module. Error: ${error.message}`, error);
    throw error;
  }
}

export async function GET() {
  try {
    const getSupervisorStatus = await loadSupervisorModule();
    const status = await getSupervisorStatus();
    return NextResponse.json(status);
  } catch (err) {
    const error = err instanceof Error ? err : new Error("An unknown error occurred during supervisor status retrieval.");
    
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