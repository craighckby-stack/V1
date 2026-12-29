import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const supervisorModule = await import("@/lib/supervise/supervisor");
    const getSupervisorStatus = supervisorModule.getSupervisorStatus;

    if (typeof getSupervisorStatus !== "function") {
      throw new Error("Supervisor module did not export a callable getSupervisorStatus function.");
    }

    const status = await getSupervisorStatus();

    // Guard: ensure status is not null/undefined, which would produce invalid JSON
    if (status == null) {
      throw new Error("Supervisor status is null or undefined");
    }

    return NextResponse.json(status);
  } catch (err) {
    const error = err instanceof Error ? err : new Error("An unknown error occurred during supervisor status retrieval.");
    const isConfigError = error.message.includes("Supervisor module did not export a callable getSupervisorStatus function.");

    console.error(`[api/supervise/status] Failed to retrieve supervisor status. Error: ${error.message}`, error);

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