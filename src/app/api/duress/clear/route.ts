import { NextResponse } from "next/server";
import { clearSafeMode } from "@/lib/pipeline/core/duress";

// Constants
const MAX_BY_LENGTH = 60;
const DEFAULT_BY = "operator";
const ERROR_INVALID_JSON = "Invalid JSON format in request body.";
const ERROR_CLEAR_FAILED = "Failed to clear safe mode. The underlying duress protocol error requires server log inspection for details.";

// Types
interface ClearRequestBody {
  by?: string;
}

/**
 * Parses and validates the request body for the clear safe mode endpoint.
 * @throws {Error} if the body is invalid.
 */
function parseClearRequestBody(body: any): string {
  if (
    typeof body === "object" &&
    body !== null &&
    "by" in body &&
    typeof body.by === "string" &&
    body.by.trim().length > 0
  ) {
    return body.by.trim().slice(0, MAX_BY_LENGTH);
  }
  throw new Error(ERROR_INVALID_JSON);
}

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  let by = DEFAULT_BY;

  try {
    const jsonBody = await req.json();
    by = parseClearRequestBody(jsonBody);
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : String(e);
    console.error("[api/duress/clear] Failed to parse request body. Returning 400.", errorMessage);
    return NextResponse.json(
      { ok: false, error: ERROR_INVALID_JSON },
      { status: 400 }
    );
  }

  try {
    const result = await clearSafeMode(by);
    return NextResponse.json({ ok: true, cleared: result.cleared });
  } catch (err) {
    console.error("[api/duress/clear] Failed to clear safe mode:", err);
    return NextResponse.json(
      { ok: false, error: ERROR_CLEAR_FAILED },
      { status: 500 }
    );
  }
}