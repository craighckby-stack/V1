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
 * Validates the structure and content of the coherence gate request body.
 * @param body The parsed request body.
 * @returns NextResponse.json with 400 status if validation fails, otherwise null.
 */
function validateCoherenceRequest(body: unknown): NextResponse | null {
  if (typeof body !== 'object' || body === null) {
    return NextResponse.json(
        { error: "Request body must be a valid JSON object." },
        { status: 400 }
    );
  }
  
  const typedBody = body as CoherenceGateRequest;

  if (typeof typedBody.originalCode !== "string" || typeof typedBody.proposedCode !== "string") {
    return NextResponse.json(
      { error: "originalCode and proposedCode must be provided as strings" },
      { status: 400 }
    );
  }

  if (typedBody.originalCode.trim() === "" || typedBody.proposedCode.trim() === "") {
    return NextResponse.json(
      { error: "originalCode and proposedCode must be non-empty strings" },
      { status: 400 }
    );
  }
  return null;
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
        { status: 400 }
    );
  }

  const validationError = validateCoherenceRequest(body);
  if (validationError) {
    return validationError;
  }

  const typedBody = body as CoherenceGateRequest;

  const origLen = typedBody.originalCode.length;
  const propLen = typedBody.proposedCode.length;
  
  let structuralDriftRatio: number;

  if (origLen === 0) {
    // If original code is empty, drift is 0 if proposed is also empty, 
    // otherwise, it's considered maximal drift (or handle as an edge case failure).
    // Given validation ensures non-empty strings, this path should theoretically not be hit, 
    // but defensive coding requires handling division by zero.
    structuralDriftRatio = propLen === 0 ? 0 : Infinity;
  } else {
    structuralDriftRatio = Math.abs(propLen - origLen) / origLen;
  }
      
  const passed = structuralDriftRatio < 0.7;
  
  // saturationScore is a derived DIAGNOSTIC mirror of the drift ratio
  // (1 - ratio), reported for dashboards; the gate decision uses the
  // ratio directly. Audit 2026-12-04: on the defensive Infinity path
  // (empty original) this used to compute max(0, 1 - Infinity) = 0 —
  // fine — but the formula's plain form reads as "max drift → 0%
  // headroom"... while some readers inverted it. Pin the Infinity case
  // explicitly so the semantics are unambiguous: maximal drift consumes
  // ALL similarity headroom.
  const saturationScore = structuralDriftRatio === Infinity
    ? 0
    : Math.max(0, 1 - structuralDriftRatio);
  
  const status: CoherenceStatus = passed ? "COHERENT" : "EXCESSIVE_DRIFT";

  const response: CoherenceGateResponse = {
    passed,
    structuralDriftRatio,
    saturationScore,
    status,
  };
  return NextResponse.json(response);
}