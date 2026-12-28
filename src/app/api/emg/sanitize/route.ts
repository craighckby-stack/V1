import { NextResponse } from "next/server";
import { sanitizeAndGovern } from "@/lib/pipeline/emg/sanitizer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface SanitizeRequest {
  code: string;
}

const INTERNAL_SERVER_ERROR_STATUS = 500;
const BAD_REQUEST_STATUS = 400;

/**
 * Parses and validates the request body for the sanitization endpoint.
 * Returns NextResponse.json on failure, or the validated body on success.
 */
async function parseSanitizeRequest(req: Request): Promise<NextResponse | SanitizeRequest> {
  // Ensure the endpoint only accepts POST requests
  if (req.method !== "POST") {
    return NextResponse.json(
      { error: "Method not allowed. Use POST." },
      { status: 405 }
    );
  }

  try {
    const parsedBody = await req.json();

    // Input Validation: Check structure and type robustly immediately after parsing
    if (typeof parsedBody !== 'object' || parsedBody === null || typeof parsedBody.code !== 'string') {
      return NextResponse.json(
        { error: "Invalid request body format. Expected { code: string }." },
        { status: BAD_REQUEST_STATUS }
      );
    }
    return parsedBody as SanitizeRequest;

  } catch (e) {
    if (e instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON format in request body. Ensure the body is valid JSON." },
        { status: BAD_REQUEST_STATUS }
      );
    }
    // audit 2026-12-10: full detail server-side, fixed message to the client
    // (the raw err.message used to ride along).
    console.error("[api/emg/sanitize] body read failed", e);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: INTERNAL_SERVER_ERROR_STATUS }
    );
  }
}

export async function POST(req: Request) : Promise<NextResponse<unknown>> {
  const validationResponse = await parseSanitizeRequest(req);

  if (validationResponse instanceof NextResponse) {
    return validationResponse;
  }

  const body = validationResponse as SanitizeRequest;

  try {
    // Assuming sanitizeAndGovern might return a Promise based on context/best practice for API routes
    const result = await sanitizeAndGovern(body.code);

    // Construct response directly
    return NextResponse.json({
      clean: result.clean,
      sanitizedCode: result.sanitizedCode,
      violations: result.violations,
      errorClass: result.errorClass,
      highEntropyTokensFound: result.highEntropyTokensFound,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side (sanitizer internals),
    // fixed message to the client (the old context string included the
    // raw err.message).
    console.error("[api/emg/sanitize]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: INTERNAL_SERVER_ERROR_STATUS }
    );
  }
}