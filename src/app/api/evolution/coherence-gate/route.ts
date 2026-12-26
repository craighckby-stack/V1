import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface CoherenceGateRequest {
  originalCode: string;
  proposedCode: string;
}

type CoherenceStatus = "COHERENT" | "EXCESSIVE_DRIFT";

interface CoherenceGateResponse {
  passed: boolean;
  structuralDriftRatio: number;
  saturationScore: number;
  status: CoherenceStatus;
}

/**
 * Constants for the coherence gate functionality
 */
const COHERENCE_THRESHOLD = 0.7;
const BAD_REQUEST_STATUS = 400;

/**
 * Validates the structure and content of the coherence gate request body.
 * @param body The parsed request body.
 * @returns NextResponse.json with 400 status if validation fails, otherwise null.
 */
function validateRequest(body: unknown): NextResponse | null {
  if (typeof body !== 'object' || body === null) {
    return NextResponse.json(
        { error: "Request body must be a valid JSON object." },
        { status: BAD_REQUEST_STATUS }
    );
  }
  
  const typedBody = body as CoherenceGateRequest;

  if (typeof typedBody.originalCode !== "string" || typeof typedBody.proposedCode !== "string") {
    return NextResponse.json(
      { error: "originalCode and proposedCode must be provided as strings" },
      { status: BAD_REQUEST_STATUS }
    );
  }

  if (typedBody.originalCode.trim() === "" || typedBody.proposedCode.trim() === "") {
    return NextResponse.json(
      { error: "originalCode and proposedCode must be non-empty strings" },
      { status: BAD_REQUEST_STATUS }
    );
  }
  return null;
}

/**
 * Determines the CoherenceStatus based on the structural drift ratio threshold.
 * @param structuralDriftRatio The calculated drift ratio.
 * @returns The corresponding CoherenceStatus.
 */
function getCoherenceStatus(structuralDriftRatio: number): CoherenceStatus {
  return structuralDriftRatio < COHERENCE_THRESHOLD ? "COHERENT" : "EXCESSIVE_DRIFT";
}

/**
 * Handles the structural drift ratio calculation when the original code length is zero.
 * @param propLen Length of proposed code.
 * @returns The structural drift ratio (0 if propLen is 0, 1 if propLen > 0).
 */
function getDriftRatioForEmptyOriginal(propLen: number): number {
  return propLen === 0 ? 0 : 1;
}

/**
 * Calculates the structural drift ratio and saturation score based on code lengths.
 * @param originalLen Length of original code.
 * @param propLen Length of proposed code.
 * @returns An object containing structuralDriftRatio and saturationScore.
 */
function calculateCoherence(originalLen: number, propLen: number): { structuralDriftRatio: number; saturationScore: number } {
  let structuralDriftRatio: number;

  if (originalLen === 0) {
    // If original code is empty, drift is 0 if proposed is also empty, 
    // otherwise, it's considered maximal drift (1.0) based on the formula 1 - saturation.
    structuralDriftRatio = getDriftRatioForEmptyOriginal(propLen);
  } else {
    structuralDriftRatio = Math.abs(propLen - originalLen) / originalLen;
  }
      
  // Clamp ratio to [0, 1] for robustness against floating point errors or unexpected inputs
  structuralDriftRatio = Math.max(0, Math.min(1, structuralDriftRatio));
    
  // saturationScore is a derived DIAGNOSTIC mirror of the drift ratio
  const saturationScore = structuralDriftRatio === 1
    ? 0 // Maximal drift implies minimum saturation (0) based on the formula 1 - drift
    : structuralDriftRatio === 0 ? 1 : Math.max(0, 1 - structuralDriftRatio);
    
  return { structuralDriftRatio, saturationScore };
}

/**
 * Class for building API responses consistently
 */
class ResponseBuilder {
  /**
   * Creates a coherent gate response object
   * @param structuralDriftRatio The calculated drift ratio
   * @param saturationScore The calculated saturation score
   * @returns The CoherenceGateResponse object
   */
  static buildCoherenceGateResponse(structuralDriftRatio: number, saturationScore: number): CoherenceGateResponse {
    const status: CoherenceStatus = getCoherenceStatus(structuralDriftRatio);
    const passed = status === "COHERENT";
    
    return {
        passed,
        structuralDriftRatio,
        saturationScore,
        status,
    };
  }
}

/**
 * POST /api/evolution/coherence-gate
 *
 * Lightweight length-ratio coherence check used by the front-end to decide
 * whether a candidate refactoring should be queued for the full pipeline.
 * Passes when |propLen - origLen| / origLen < 0.7.
 */
export async function POST(req: Request) : Promise<NextResponse<unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    // Provide actionable error context on JSON parsing failure.
    return NextResponse.json(
        { error: "Failed to parse request body. Ensure the request content type is application/json and the body is valid JSON." },
        { status: BAD_REQUEST_STATUS }
    );
  }

  const validationError = validateRequest(body);
  if (validationError) {
    return validationError;
  }

  const typedBody = body as CoherenceGateRequest;

  const origLen = typedBody.originalCode.length;
  const propLen = typedBody.proposedCode.length;
  
  const { structuralDriftRatio, saturationScore } = calculateCoherence(origLen, propLen);
      
  const response = ResponseBuilder.buildCoherenceGateResponse(structuralDriftRatio, saturationScore);
  
  return NextResponse.json(response);
}