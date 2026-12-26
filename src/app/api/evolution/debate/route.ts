import { NextResponse } from "next/server";
import { conductLlmDebate, resolveDebateTopic } from "@/lib/pipeline/llm/debate-llm";
import { validateDebateRequest, DebateRequest } from "@/lib/validation/debate-validation";
import { DebateError } from "@/lib/errors/debate-error";
import { logger } from "@/lib/utils/logger";
import { DebateRequestDTO, DebateResponseDTO } from "@/lib/dto/debate-dto";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const BAD_REQUEST_STATUS = 400;
const INTERNAL_SERVER_ERROR_STATUS = 500;

/**
 * POST /api/evolution/debate
 * Runs the LLM-driven dual-perspective review tribunal (Security +
 * Architecture in parallel, then Lead synthesis). If any LLM call fails,
 * conductLlmDebate THROWS — no fabricated fallback verdict. The error is
 * returned honestly as a 500.
 */
export async function POST(req: Request) {
  let body: DebateRequest;

  try {
    const json = await req.json();
    body = validateDebateRequest(json);
  } catch (e) {
    return handleBadRequestError(e);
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
    
    logger.info("LLM debate completed successfully", {
      filePath: body.filePath,
      topic: effectiveTopic
    });
    
    return NextResponse.json({
      ...result,
    });
  } catch (err: unknown) {
    return handleDebateExecutionError(err, body);
  }
}

/**
 * Handles bad request errors with appropriate logging and response
 */
function handleBadRequestError(error: unknown): NextResponse {
  let errorMessage: string;
  
  if (error instanceof SyntaxError) {
    errorMessage = "Invalid JSON format in request body.";
    logger.warn("Invalid JSON format in request body");
  } else if (error instanceof DebateError) {
    errorMessage = error.message;
    logger.warn("Debate validation error", { error: error.message });
  } else if (error instanceof Error) {
    errorMessage = error.message;
    logger.warn("Request validation error", { error: error.message });
  } else if (typeof error === 'string') {
    errorMessage = error;
    logger.warn("Request validation error", { error });
  } else {
    errorMessage = "Unknown input error during request parsing or validation.";
    logger.error("Unknown input error during request parsing or validation", { error });
  }
  
  return NextResponse.json(
    { error: `Invalid request body: ${errorMessage}` },
    { status: BAD_REQUEST_STATUS }
  );
}

/**
 * Handles debate execution errors with appropriate logging and response
 */
function handleDebateExecutionError(error: unknown, request: DebateRequest): NextResponse {
  // Log the full error internally for pipeline observability
  logger.error("LLM Debate Execution Error", { 
    error,
    filePath: request.filePath,
    candidateCode: request.candidateCode.substring(0, 50) + '...', // Log first 50 chars for privacy
    topic: request.topic 
  });

  // Return a standardized 500 response with a clear, non-leaking message
  return NextResponse.json(
    { error: `LLM debate failed for ${request.filePath}. Please check the logs for full details.` },
    { status: INTERNAL_SERVER_ERROR_STATUS }
  );
}