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
 * GET /api/autofork — the auto-fork ingester status.
 *   { configured, seedsCount, enabledSeeds, seeds: [{repo, enabled, reason}],
 *     ingestedFiles, candidateLessons, bySystem: [{system, lessons}] }
 * Read-only.
 *
 * POST /api/autofork — trigger a scan now (operator gesture).
 *   Runs ingestAutoFork() — one repo per scan, up to 3 files, budget-capped.
 *   Returns the AutoForkResult. The operator uses this via the
 *   `autofork scan` console command.
 */
export async function GET() {
  try {
    const status = await getAutoForkStatus();
    return NextResponse.json(status);
  } catch (err) {
    return NextResponse.json(
      { error: `autofork status failed: ${(err as Error).message}` },
      { status: INTERNAL_SERVER_ERROR_STATUS },
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const repo = body?.repo;

    if (!isRepoString(repo)) {
      // Input validation failed: missing or invalid 'repo' field.
      return NextResponse.json(
        { error: "Invalid request body: 'repo' must be a non-empty string." },
        BAD_REQUEST_RESPONSE,
      );
    }

    const repoOverride = (repo as string).trim();

    const result = await ingestAutoFork(undefined, repoOverride);
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof SyntaxError) {
      // JSON parsing failed (e.g., malformed body)
      return NextResponse.json(
        { error: "Failed to parse request body: body must be valid JSON." },
        BAD_REQUEST_RESPONSE,
      );
    }
    // Handle other potential errors during request reading or processing
    return NextResponse.json(
      { error: `Request processing failed: ${(err as Error).message}` },
      { status: INTERNAL_SERVER_ERROR_STATUS },
    );
  }
}