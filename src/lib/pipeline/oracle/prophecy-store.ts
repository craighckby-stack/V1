import { db } from "@/lib/db";
import type { Prophecy } from "@prisma/client";

/** A prophecy with the fields the UI needs. Same shape as the model —
 *  the model already excludes the secret-bearing fields (there are none
 *  on Prophecy; claims are public). Provided as a typed alias so callers
 *  don't import the Prisma type directly. */
export type ProphecyRow = Prophecy;

/** Create a new prophecy. Used by the generator after the LLM returns a
 *  validated claim. Returns the saved row on success, null on DB error.
 *  The generator is responsible for validating the claim's shape
 *  (non-empty fields, confidence in [0,1], evaluateBy in the future)
 *  before calling this — the store trusts what it's given. */
export async function createProphecy(input: {
  claim: string;
  confidence: number;
  rationale: string;
  falsifiabilityCriterion: string;
  evaluateBy: Date;
  contextSha?: string | null;
  historySnapshot?: string | null;
  domain?: string | null;
}): Promise<ProphecyRow | null> {
  // Validate input using helper function
  validateProphecyInput(input);

  if (!db) {
    console.error("Database connection (db) is not initialized in createProphecy. Cannot create prophecy.");
    return null;
  }

  try {
    return await db.prophecy.create({
      data: {
        claim: input.claim,
        confidence: input.confidence,
        rationale: input.rationale,
        falsifiabilityCriterion: input.falsifiabilityCriterion,
        evaluateBy: input.evaluateBy,
        contextSha: input.contextSha ?? null,
        historySnapshot: input.historySnapshot ?? null,
        domain: input.domain ?? null,
        status: "pending",
      },
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const claimSnippet = input.claim.substring(0, 30) + (input.claim.length > 30 ? '...' : '');
    const inputContext = JSON.stringify(input).length < 2048 ? JSON.stringify(input) : '[Input too large to log]';
    console.error(`Database error in createProphecy for claim "${claimSnippet}": DB operation failed. Full input context: ${inputContext}. Error: ${errorMessage}`);
    return null;
  }
}

function validateProphecyInput(input: {
  claim: string;
  confidence: number;
  rationale: string;
  falsifiabilityCriterion: string;
  evaluateBy: Date;
  contextSha?: string | null;
  historySnapshot?: string | null;
  domain?: string | null;
}): void {
  if (!input.claim?.trim()) {
    throw new Error("createProphecy validation failed: Missing or empty claim.");
  }
  if (!input.rationale?.trim()) {
    throw new Error("createProphecy validation failed: Missing or empty rationale.");
  }
  if (!input.falsifiabilityCriterion?.trim()) {
    throw new Error("createProphecy validation failed: Missing or empty falsifiabilityCriterion.");
  }
  if (typeof input.confidence !== 'number' || input.confidence < 0 || input.confidence > 1) {
    throw new Error(`createProphecy validation failed: Invalid confidence value (${input.confidence}). Must be in [0, 1].`);
  }
  if (!(input.evaluateBy instanceof Date) || isNaN(input.evaluateBy.getTime())) {
    throw new Error("createProphecy validation failed: Invalid evaluateBy date provided.");
  }
  
  // Validate optional string fields
  if (input.contextSha !== null && input.contextSha !== undefined && !input.contextSha.trim()) {
    throw new Error("createProphecy validation failed: contextSha must be a non-empty string or null/undefined.");
  }
  if (input.historySnapshot !== null && input.historySnapshot !== undefined && !input.historySnapshot.trim()) {
    throw new Error("createProphecy validation failed: historySnapshot must be a non-empty string or null/undefined.");
  }
  if (input.domain !== null && input.domain !== undefined && !input.domain.trim()) {
    throw new Error("createProphecy validation failed: domain must be a non-empty string or null/undefined.");
  }
}

/** All pending prophecies, oldest first. Used by the evaluator to find
 *  prophecies whose deadline has passed (or that the user manually
 *  triggered evaluation on). Oldest-first is important: the evaluator
 *  should judge the prophecy with the longest waiting time first, so
 *  the track record reflects "what we said would happen, judged when
 *  we said it would." */
export async function listPendingProphecies(): Promise<ProphecyRow[]> {
  if (!db) {
    console.error('[listPendingProphecies] db is not initialized');
    throw new Error("Database connection (db) is not initialized. Cannot list pending prophecies.");
  }
  try {
    return await db.prophecy.findMany({
      where: { status: "pending" },
      orderBy: { createdAt: "asc" },
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to query pending prophecies from the database. Check DB connection or schema. Error: ${errorMessage}`);
  }
}

/** Pending prophecies whose evaluateBy deadline has passed. The
 *  evaluator's primary input. The `asOf` parameter lets a caller
 *  backfill (e.g. evaluate as of an hour ago for testing). Defaults to
 *  now. */
export async function listDueProphecies(asOf: Date = new Date()): Promise<ProphecyRow[]> {
  if (!db) {
    throw new Error("Database connection (db) is not initialized. Cannot list due prophecies.");
  }
  try {
    return await db.prophecy.findMany({
      where: {
        status: "pending",
        evaluateBy: { lte: asOf },
      },
      orderBy: { evaluateBy: "asc" },
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to list due prophecies in listDueProphecies: DB query failed. Error: ${errorMessage}`);
  }
}

/** Recent prophecies of any status, newest first. The UI's main view —
 *  shows the system's latest predictions and their outcomes. Limited
 *  because the full history could grow large; the UI paginates further. */
export async function listRecentProphecies(limit: number = 50): Promise<ProphecyRow[]> {
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) {
    throw new Error(`listRecentProphecies received invalid limit: ${limit}. Limit must be a positive integer.`);
  }

  if (!db) {
    throw new Error("Database connection (db) is not initialized. Cannot list recent prophecies.");
  }

  try {
    return await db.prophecy.findMany({
      orderBy: { createdAt: "desc" },
      take: limit,
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to list recent prophecies in listRecentProphecies: DB query failed. Context: Limit=${limit}. Error: ${errorMessage}`);
  }
}

/** One prophecy by id, for the per-prophecy UI view and the evaluator's
 *  per-target path. */
export async function getProphecy(id: string): Promise<ProphecyRow | null> {
  // Validate id parameter
  if (typeof id !== 'string' || !id.trim()) {
    console.warn(`Attempted to get prophecy with invalid ID: ${id}`);
    return null;
  }

  if (!db) {
    console.error("Database connection (db) is not initialized in getProphecy.");
    return null;
  }

  try {
    const prophecy = await db.prophecy.findUnique({ where: { id } });
    if (!prophecy) {
      return null; // Explicitly return null if not found
    }
    return prophecy;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Failed to get prophecy with ID ${id} in getProphecy: DB operation failed. Error: ${errorMessage}`);
    return null;
  }
}

/** Get all prophecies matching a specific status. */
export async function getProphecyByStatus(status: "pending" | "fulfilled" | "failed" | "retired"): Promise<ProphecyRow[]> {
  // Validate status parameter
  if (!["pending", "fulfilled", "failed", "retired"].includes(status)) {
    throw new Error(`getProphecyByStatus received invalid status: ${status}. Must be one of: pending, fulfilled, failed, retired.`);
  }

  // Guard against uninitialized db to prevent runtime crashes
  if (!db) {
    console.error(`getProphecyByStatus called with missing db context for status ${status}`);
    return [];
  }

  try {
    return await db.prophecy.findMany({
      where: { status },
      orderBy: { createdAt: "asc" },
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Failed to get prophecies by status ${status} in getProphecyByStatus: DB query failed. Error: ${errorMessage}`);
    return [];
  }
}

/** Mark a prophecy as judged. Called by the evaluator with the verdict
 *  (fulfilled | failed | retired) and the reasoning. Sets evaluatedAt
 *  to now. Returns the updated row, or null on DB error. */
export async function judgeProphecy(
  id: string,
  verdict: "fulfilled" | "failed" | "retired",
  evaluation: string,
): Promise<ProphecyRow | null> {
  // Input validation guards
  if (typeof id !== 'string' || !id.trim()) {
    console.error(`judgeProphecy failed: Invalid or empty ID provided. Input ID: ${id}`);
    return null;
  }
  
  if (!["fulfilled", "failed", "retired"].includes(verdict)) {
    console.error(`judgeProphecy failed: Invalid verdict provided: ${verdict}. Must be one of "fulfilled", "failed", or "retired".`);
    return null;
  }
  
  if (typeof evaluation !== 'string' || !evaluation.trim()) {
    console.error(`judgeProphecy failed: Evaluation string is empty for ID ${id}.`);
    return null;
  }

  try {
    const updated = await db.prophecy.update({
      where: { id },
      data: {
        status: verdict,
        evaluation,
        evaluatedAt: new Date(),
      },
    });
    return updated;
  } catch (error) {
    // Check for Prisma specific errors (e.g., P2025 for not found)
    if (error instanceof Error && 'code' in error && (error.code === 'P2025')) {
        console.warn(`Attempted to judge non-existent prophecy with ID ${id}. No update performed.`);
        return null;
    }
    
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Log all other DB errors with full context
    console.error(`Failed to judge prophecy with ID ${id} in judgeProphecy: DB operation failed. Error details: ${errorMessage}`);
    return null;
  }
}

/** Counts for the track-record display. Each status bucket, plus the
 *  total. The calibration metric is computed by the caller (status.ts
 *  route) using these counts + the per-prophecy confidence values —
 *  this function deliberately returns only counts so the store stays
 *  a thin layer. */
export async function getProphecyCounts(): Promise<{
  pending: number;
  fulfilled: number;
  failed: number;
  retired: number;
  total: number;
}> {
  if (!db) {
    throw new Error("Database connection (db) is not initialized. Cannot get prophecy counts. Check initialization logic in @/lib/db.");
  }

  try {
    // Use a single query with groupBy for better performance
    const result = await db.prophecy.groupBy({
      by: ['status'],
      _count: {
        status: true,
      },
    });

    const counts: {
      pending: number;
      fulfilled: number;
      failed: number;
      retired: number;
      total: number;
    } = {
      pending: 0,
      fulfilled: 0,
      failed: 0,
      retired: 0,
      total: 0,
    };

    if (Array.isArray(result)) {
      let calculatedTotal = 0;
      const statusMap: Record<string, keyof typeof counts> = {
        "pending": "pending",
        "fulfilled": "fulfilled",
        "failed": "failed",
        "retired": "retired",
      };

      for (const item of result) {
        // Robust check: ensure status exists and is mapped before accessing counts
        if (item.status && typeof item._count?.status === 'number' && statusMap[item.status]) {
          const key = statusMap[item.status];
          const count = item._count.status;
          counts[key] = count;
          calculatedTotal += count;
        }
      }
      counts.total = calculatedTotal;
    } else {
      throw new Error("Unexpected result type from db.prophecy.groupBy: expected array, got non-array. Check Prisma schema/query.");
    }

    return counts;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // Provide actionable context on failure
    throw new Error(`Failed to retrieve prophecy counts from database. Ensure 'prophecy' table exists and 'status' column is correctly indexed. Details: ${errorMessage}`);
  }
}

/** All fulfilled + failed prophecies with their confidence, used to
 *  compute the calibration metric. The metric (computed by the caller)
 *  is: of prophecies with confidence >= 0.7, what fraction were
 *  fulfilled? A well-calibrated system should hit ~70%. We return the
 *  raw rows so the caller can compute any threshold-based metric
 *  without re-querying. */
export async function getJudgedPropheciesForCalibration(): Promise<
  Array<{ confidence: number; status: string }>
> {
  try {
    const prophecies = await db.prophecy.findMany({
      where: { status: { in: ["fulfilled", "failed"] } },
      select: { confidence: true, status: true },
    });
    
    return prophecies as Array<{ confidence: number; status: string }>;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to retrieve judged prophecies for calibration: DB query failed. Context: getJudgedPropheciesForCalibration. Error: ${errorMessage}`);
  }
}