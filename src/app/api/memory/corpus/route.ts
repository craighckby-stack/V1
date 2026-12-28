import { NextResponse } from "next/server";
import { getCorpusStatus, getFleetDigest, searchEngines } from "@/lib/pipeline/autonomous/githistory-corpus";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_MATCHED_TERMS = 5;
const MAX_SAMPLE_HITS = 3;
const MAX_KEYWORD_LENGTH = 200;
const DEFAULT_DEMO_KEYWORD = "orchestrator agent loop";

const BAD_REQUEST_STATUS = 400;
const INTERNAL_SERVER_ERROR_STATUS = 500;
const SERVER_ERROR_STATUS = 500;

/**
 * Formats a single search hit into the required sample structure.
 */
const formatSampleHit = (h: ReturnType<typeof searchEngines>[number]) => {
  const matchedTerms = Array.isArray(h.matchedTerms) ? h.matchedTerms.slice(0, MAX_MATCHED_TERMS) : [];
  return {
    id: h.engine.id,
    role: h.engine.role,
    score: Number(h.score.toFixed(2)),
    matched: matchedTerms,
  };
};

/**
 * GET /api/memory/corpus[?keyword=...]
 *
 * Operator-facing view of the GitHistory-Sync corpus (the three
 * memory/commit-history.*.json archive files the fleet harvester keeps
 * in sync). Read-only, no LLM, no DB — a pure file read through the
 * corpus module's mtime-checked live loader:
 *
 *   - status: loaded flag + engine/failed/successful/repo counts +
 *     the archive's generatedAt
 *   - digest: the exact bounded fleet digest the lesson distiller
 *     appends to its history digest (so the operator can audit what
 *     evidence the distiller sees, including the honest CI-pending
 *     split of the "failed" bucket)
 *   - sampleHits: what searchEngines returns for the keyword (the demo
 *     term when none is given), so the prior-art retrieval is visible
 *     without running a cycle
 *
 * All three reads are synchronous (local file reads through the corpus
 * module's cache) — there is nothing here to race a timeout against.
 */
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawKeyword = searchParams.get("keyword");

    // Validate keyword length and content
    const keyword =
      typeof rawKeyword === "string" && rawKeyword.trim() !== ""
        ? rawKeyword.trim()
        : null;

    if (keyword === null) {
      // Empty or missing keyword is invalid input
      return NextResponse.json(
        { ok: false, error: "Keyword parameter is required and cannot be empty." },
        { status: BAD_REQUEST_STATUS }
      );
    }

    if (keyword.length > MAX_KEYWORD_LENGTH) {
      return NextResponse.json(
        { ok: false, error: `Keyword exceeds maximum length of ${MAX_KEYWORD_LENGTH} characters.` },
        { status: BAD_REQUEST_STATUS }
      );
    }

    // Log when default keyword is used for diagnostics
    if (keyword === DEFAULT_DEMO_KEYWORD) {
      console.log("Corpus API: Using default demo keyword (no keyword provided)");
    }

    // Run status and digest fetches in parallel to reduce latency
    const [status, digest] = await Promise.all([
      getCorpusStatus(),
      getFleetDigest(),
    ]);
    
    const hits = searchEngines(keyword, MAX_SAMPLE_HITS);

    if (!Array.isArray(hits)) {
      console.error("Corpus API Error: searchEngines did not return an array for keyword:", keyword, "Returned type:", typeof hits);
      return NextResponse.json(
        { ok: false, error: "Internal error: Corpus search returned invalid data structure. Expected an array." },
        { status: INTERNAL_SERVER_ERROR_STATUS }
      );
    }

    const sampleHits = hits.map(formatSampleHit);

    return NextResponse.json({ ok: true, keyword, status, digest, sampleHits });
  } catch (e) {
    // Preserve original error details for better diagnostics
    const error = e instanceof Error ? e : new Error("Unknown corpus read failure during request processing.");
    console.error("Corpus API Error:", error.message, error.stack);
    return NextResponse.json(
      { ok: false, error: "Internal server error while accessing corpus data. Check server logs for details." },
      { status: SERVER_ERROR_STATUS }
    );
  }
}