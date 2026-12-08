import { NextResponse } from "next/server";
import { getDropboxStatus, ingestDropbox } from "@/lib/pipeline/autonomous/dropbox-ingester";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const INTERNAL_SERVER_ERROR_STATUS = 500;
const RETRIEVING_DROPBOX_STATUS_CONTEXT = "retrieving Dropbox status";
const TRIGGERING_INGESTION_SCAN_CONTEXT = "triggering Dropbox ingestion scan";

/**
 * Helper function to standardize error responses.
 * @param error The error object or message.
 * @param context A descriptive string for logging.
 * @param status HTTP status code.
 * @returns NextResponse.
 */
function createErrorResponse(error: unknown, context: string, status: number = INTERNAL_SERVER_ERROR_STATUS): NextResponse {
  const errorMessage = error instanceof Error ? error.message : String(error);
  console.error(`Error during ${context}:`, errorMessage);
  
  return NextResponse.json(
    { error: `Failed to ${context}. Details: ${errorMessage}` },
    { status: status },
  );
}

/**
 * Safely retrieves Dropbox status, ensuring the result is a valid object.
 * @returns The Dropbox status object or throws a specific Error if retrieval fails or data is invalid.
 */
async function getDropboxStatusSafe() {
  const status = await getDropboxStatus();
  if (typeof status !== 'object' || status === null) {
    throw new Error("Dropbox status retrieval failed: returned non-object or null data.");
  }
  return status;
}

/**
 * Retrieves a focused ingestion status (e.g., pending/total files) without full status retrieval overhead.
 * @returns An object containing relevant ingestion metrics.
 */
async function getDropboxIngestionStatus() {
    const status = await getDropboxStatusSafe();
    // Assuming status object contains totalFiles, ingestedFiles, pendingFiles
    if (typeof status.totalFiles === 'undefined' || typeof status.ingestedFiles === 'undefined' || typeof status.pendingFiles === 'undefined') {
        throw new Error("Dropbox status object is missing required ingestion fields (totalFiles, ingestedFiles, pendingFiles).");
    }
    return {
        totalFiles: status.totalFiles,
        ingestedFiles: status.ingestedFiles,
        pendingFiles: status.pendingFiles,
    };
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
    return createErrorResponse(err, RETRIEVING_DROPBOX_STATUS_CONTEXT, INTERNAL_SERVER_ERROR_STATUS);
  }
}

/**
 * GET /api/dropbox/status-summary — focused ingestion status.
 * Read-only, low latency.
 */
export async function GET_SUMMARY() : Promise<NextResponse<unknown>> {
    try {
        const status = await getDropboxIngestionStatus();
        return NextResponse.json(status);
    } catch (err) {
        return createErrorResponse(err, "retrieving Dropbox ingestion summary", INTERNAL_SERVER_ERROR_STATUS);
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
    return createErrorResponse(err, TRIGGERING_INGESTION_SCAN_CONTEXT, INTERNAL_SERVER_ERROR_STATUS);
  }
}