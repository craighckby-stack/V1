import { NextResponse } from "next/server";
import { getDropboxStatus, ingestDropbox } from "@/lib/pipeline/autonomous/dropbox-ingester";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Helper function to standardize error responses.
 * @param error The error object or message.
 * @param context A descriptive string for logging.
 * @param status HTTP status code.
 * @returns NextResponse.
 */
function createErrorResponse(error: unknown, context: string, status: number = 500): NextResponse {
  const errorMessage = error instanceof Error ? error.message : String(error);
  console.error(`Error during ${context}:`, errorMessage);
  
  // Context-specific error message replacements
  const contextReplacements: Record<string, string> = {
    "retrieving Dropbox status": "retrieve status",
    "triggering Dropbox ingestion scan": "trigger ingestion scan"
  };
  
  const formattedContext = contextReplacements[context] || context.toLowerCase();
  return NextResponse.json(
    { error: `Failed to ${formattedContext}. Details: ${errorMessage}` },
    { status: status },
  );
}

/**
 * Safely retrieves Dropbox status, ensuring the result is a valid object.
 * @returns The Dropbox status object or throws a specific Error if retrieval fails or data is invalid.
 */
async function getDropboxStatusSafe() {
  try {
    const status = await getDropboxStatus();
    if (typeof status !== 'object' || status === null) {
      throw new Error("getDropboxStatus returned non-object or null data.");
    }
    return status;
  } catch (err) {
    // Ensure we throw a proper Error object with context, regardless of what 'err' is.
    const errorMessage = err instanceof Error ? err.message : `Unknown error during Dropbox status retrieval: ${String(err)}`;
    // Throwing a specific error with context is better than relying on the caller to parse the generic error.
    throw new Error(`Dropbox status retrieval failed: ${errorMessage}`);
  }
}

/**
 * GET /api/dropbox — the dropbox ingester status.
 *   { configured, totalFiles, ingestedFiles, pendingFiles,
 *     candidateLessons, bySystem: [{ system, lessons }] }
 * Read-only.
 */
export async function GET() : Promise<NextResponse<unknown>> {
  try {
    const status = await getDropboxStatusSafe();
    return NextResponse.json(status);
  } catch (err) {
    return createErrorResponse(err, "retrieving Dropbox status", 500);
  }
}

/**
 * POST /api/dropbox — trigger a scan now (operator gesture).
 *   Runs ingestDropbox() with the budget cap (MAX_INGEST_PER_SCAN=3).
 *   Returns the IngestResult. The operator uses this via the
 *   `dropbox scan` console command.
 */
export async function POST() : Promise<NextResponse<unknown>> {
  try {
    const result = await ingestDropbox();
    return NextResponse.json(result);
  } catch (err) {
    return createErrorResponse(err, "triggering Dropbox ingestion scan", 500);
  }
}