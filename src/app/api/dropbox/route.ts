import { NextResponse } from "next/server";
import { getDropboxStatus, ingestDropbox } from "@/lib/pipeline/autonomous/dropbox-ingester";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Safely retrieves Dropbox status, ensuring the result is a valid object.
 * @returns The Dropbox status object or a default error structure if retrieval fails or data is invalid.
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
    throw new Error(errorMessage);
  }
}

/**
 * GET /api/dropbox — the dropbox ingester status.
 *   { configured, totalFiles, ingestedFiles, pendingFiles,
 *     candidateLessons, bySystem: [{ system, lessons }] }
 * Read-only.
 *
 * POST /api/dropbox — trigger a scan now (operator gesture).
 *   Runs ingestDropbox() with the budget cap (MAX_INGEST_PER_SCAN=3).
 *   Returns the IngestResult. The operator uses this via the
 *   `dropbox scan` console command.
 */
export async function GET() {
  try {
    const status = await getDropboxStatusSafe();
    return NextResponse.json(status);
  } catch (err) {
    // Return a standardized 500 error response with context
    const error = err instanceof Error ? err.message : "An unknown error occurred during status retrieval.";
    console.error("Error retrieving Dropbox status:", error);
    return NextResponse.json(
      { error: `Failed to retrieve Dropbox status. Details: ${error}` },
      { status: 500 },
    );
  }
}

export async function POST() {
  try {
    const result = await ingestDropbox();
    return NextResponse.json(result);
  } catch (err) {
    // Return a standardized 500 error response with context
    const error = err instanceof Error ? err.message : "An unknown error occurred during ingestion scan.";
    console.error("Error triggering Dropbox ingestion scan:", error);
    return NextResponse.json(
      { error: `Failed to trigger Dropbox ingestion scan. Details: ${error}` },
      { status: 500 },
    );
  }
}