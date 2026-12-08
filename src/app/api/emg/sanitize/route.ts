import { NextResponse } from "next/server";
import { sanitizeAndGovern } from "@/lib/pipeline/emg/sanitizer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface SanitizeRequest {
  code: string;
}

const INTERNAL_SERVER_ERROR_STATUS = 500;
const BAD_REQUEST_STATUS = 400;
const MAX_SNIPPET_LENGTH = 50;

/**
 * Parses and validates the request body for the sanitization endpoint.
 * Returns NextResponse.json on failure, or the validated body on success.
 */
async function parseSanitizeRequest(req: Request): Promise<NextResponse | SanitizeRequest> {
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
    // Handle all other request reading/parsing errors with specific context
    return NextResponse.json(
      { error: `Failed to read or parse request body: ${e instanceof Error ? e.message : "Unknown error during body read"}` },
      { status: INTERNAL_SERVER_ERROR_STATUS }
    );
  }
}

/**
 * Extracts and formats context from a sanitization error for a clearer 500 response.
 * @param err The error object from sanitizeAndGovern.
 * @param code The input code that caused the error.
 * @returns A formatted error message string.
 */
function getSanitizationErrorContext(err: unknown, code: string): string {
  const errorMessage = err instanceof Error ? err.message : "An unknown error occurred during sanitization.";
  const inputSnippet = code.length > 0 ? code.substring(0, Math.min(MAX_SNIPPET_LENGTH, code.length)) : "[Empty Input]";
  return `Sanitization failed for input code starting with: ${inputSnippet}... Error: ${errorMessage}`;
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
    // Catch errors originating from sanitizeAndGovern, ensuring safe casting and context
    const errorMessage = getSanitizationErrorContext(err, body.code);

    return NextResponse.json(
      { error: errorMessage },
      { status: INTERNAL_SERVER_ERROR_STATUS }
    );
  }
}