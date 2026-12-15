import { NextResponse } from "next/server";
import { conductLlmDebate, resolveDebateTopic } from "@/lib/pipeline/llm/debate-llm";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface DebateRequest {
  filePath: string;
  candidateCode: string;
  topic?: string;
}

/**
 * Validates the structure and content of the incoming debate request body.
 * Throws an Error if validation fails.
 */
function validateDebateRequest(json: unknown): DebateRequest {
    if (typeof json !== 'object' || json === null || !('filePath' in json) || !('candidateCode' in json)) {
        throw new Error("Request body structure is invalid or missing required fields: 'filePath' and 'candidateCode' are required.");
    }
    
    const req = json as { filePath: unknown; candidateCode: unknown; topic?: unknown };

    if (typeof req.filePath !== "string" || req.filePath.trim().length === 0 || 
        typeof req.candidateCode !== "string" || req.candidateCode.trim().length === 0) {
        throw new Error("filePath and candidateCode must be non-empty strings.");
    }

    if (req.topic !== undefined && (typeof req.topic !== "string" || req.topic.trim().length === 0)) {
        throw new Error("If provided, topic must be a non-empty string.");
    }

    return req as DebateRequest;
}

/**
 * POST /api/evolution/debate
 * Runs the LLM-driven dual-perspective review tribunal (Security +
 * Architecture in parallel, then Lead synthesis). If any LLM call fails,
 * conductLlmDebate THROWS — no fabricated fallback verdict. The error is
 * returned honestly as a 500.
 */
export async function POST(req: Request) {
  const BAD_REQUEST_STATUS = 400;
  let body: DebateRequest;

  try {
    const json = await req.json();
    body = validateDebateRequest(json);
  } catch (e) {
    if (e instanceof SyntaxError) {
        return NextResponse.json(
          { error: "Invalid JSON format in request body." },
          { status: BAD_REQUEST_STATUS }
        );
    }
    
    // Handle validation errors or other errors thrown during validation
    let errorMessage: string;
    if (e instanceof Error) {
        errorMessage = e.message;
    } else if (typeof e === 'string') {
        errorMessage = e;
    } else {
        errorMessage = "Unknown input error during request parsing or validation.";
    }
    
    // Return 400 for validation/input errors
    return NextResponse.json(
      { error: `Invalid request body: ${errorMessage}` },
      { status: BAD_REQUEST_STATUS }
    );
  }

  // Topic determination is fast and can proceed immediately after successful
  // validation. (resolveDebateTopic lives in the debate lib — the default-
  // substitution contract is unit-tested there without any LLM call.)
  const effectiveTopic = resolveDebateTopic(body.topic, body.filePath);
  
  try {
    // Execute LLM debate
    const result = await conductLlmDebate(
      effectiveTopic,
      body.candidateCode,
      body.filePath
    );
    return NextResponse.json({
      ...result,
    });
  } catch (err: unknown) {
    // Log the full error internally for pipeline observability before returning a sanitized response
    console.error("LLM Debate Execution Error:", err, { 
      filePath: body.filePath,
      candidateCode: body.candidateCode.substring(0, 50) + '...', // Log first 50 chars for privacy
      topic: body.topic 
    });

    // Return a standardized 500 response with a clear, non-leaking message
    return NextResponse.json(
      { error: `LLM debate failed for ${body.filePath}. Please check the logs for full details.` },
      { status: 500 }
    );
  }
}