import { NextResponse } from "next/server";
import { getAutoForkStatus, ingestAutoFork } from "@/lib/pipeline/autonomous/autofork-ingester";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const INVALID_REQUEST_STATUS = 400;
const BAD_REQUEST_RESPONSE = { status: INVALID_REQUEST_STATUS };
const INTERNAL_SERVER_ERROR_STATUS = 500;

/**
 * Checks if the input is a non-empty string after trimming whitespace.
 * @param input The value to check.
 * @returns True if the input is a non-empty string, false otherwise.
 */
const isRepoString = (input: unknown): boolean => {
  return typeof input === "string" && input.trim().length > 0;
};

/**
 * Safely retrieves the auto-fork status, providing a structured error response if retrieval fails.
 * @returns {object | NextResponse} The status object or an error response.
 */
const getAutoForkStatusSafe = async (): Promise<object | NextResponse> => {
  try {
    const status = await getAutoForkStatus();
    return status;
  } catch (err) {
    // Log full error server-side, return a specific, actionable error to the client.
    console.error("[api/autofork:GET] Failed to retrieve status:", err);
    return NextResponse.json(
      { error: "Could not retrieve autofork status due to an internal service error." },
      { status: INTERNAL_SERVER_ERROR_STATUS },
    );
  }
};

/**
 * GET /api/autofork — the auto-fork ingester status.
 *   { configured, seedsCount, enabledSeeds, seeds: [{repo, enabled, reason}],
 *     ingestedFiles, candidateLessons, bySystem: [{system, lessons}] }
 * Read-only.
 */
export async function GET() {
  const statusOrResponse = await getAutoForkStatusSafe();
  if (statusOrResponse instanceof NextResponse) {
    return statusOrResponse;
  }
  return NextResponse.json(statusOrResponse);
}

/**
 * POST /api/autofork — trigger a scan now (operator gesture).
 *   Body: { repo?: string }
 *   - { }          — ingest the next enabled seed from autofork-seeds.json
 *                    (the lib picks the first enabled seed; budget-capped,
 *                    up to 3 files per scan).
 *   - { repo }     — ingest a specific repo (ad-hoc, any public repo,
 *                    any language).
 *   Returns the AutoForkResult. The operator uses this via the
 *   `autofork scan` / `autofork scan <owner/repo>` console commands.
 */
export async function POST(req: Request) {
  try {
    const body = await req.json();

    // Ensure the request body is a JSON object as expected.
    if (typeof body !== "object" || body === null) {
      return NextResponse.json(
        { error: "Invalid request body: must be a JSON object." },
        BAD_REQUEST_RESPONSE,
      );
    }

    const repo = body.repo;

    // repo is OPTIONAL: an empty body means "ingest the next enabled
    // seed" (the ingester's default path). A repo that is present must
    // be a non-empty string (it may not have been normalized).
    if (repo !== undefined && !isRepoString(repo)) {
      // Input validation failed: 'repo' provided but invalid.
      return NextResponse.json(
        { error: "Invalid request body: 'repo' must be a non-empty string." },
        BAD_REQUEST_RESPONSE,
      );
    }

    const repoOverride = repo ? (repo as string).trim() : undefined;

    const result = await ingestAutoFork(undefined, repoOverride);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SyntaxError) {
      // JSON parsing failed (e.g., malformed body)
      console.error("[api/autofork:POST] Invalid JSON request body:", err);
      return NextResponse.json(
        { error: "Failed to parse request body: body must be valid JSON." },
        BAD_REQUEST_RESPONSE,
      );
    }
    // Handle other potential errors during request reading or processing
    console.error("[api/autofork:POST] Unexpected error:", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: INTERNAL_SERVER_ERROR_STATUS },
    );
  }
}