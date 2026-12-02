import { NextResponse } from "next/server";
import { getCorpusStatus, getFleetDigest, searchEngines } from "@/lib/pipeline/autonomous/githistory-corpus";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_MATCHED_TERMS = 5;
const MAX_SAMPLE_HITS = 3;

/**
 * Demo keyword used when the caller supplies none. The `memory` console
 * command fetches this route bare (no keyword) and renders the sample
 * prior-art search — the demo term must produce a meaningful sample against
 * whatever era the corpus is in (agent-loop engine roles are the archive's
 * dominant vocabulary). (Regression note, operator 2026-11-27: a loop
 * self-enhancement made `keyword` REQUIRED, which 400'd the bare console
 * fetch and broke the `memory` command — the parameter is optional again.)
 */
const DEFAULT_DEMO_KEYWORD = "orchestrator agent loop";

/**
 * Formats a single search hit into the required sample structure.
 */
const formatSampleHit = (h: ReturnType<typeof searchEngines>[number]) => ({
  id: h.engine.id,
  role: h.engine.role,
  score: Number(h.score.toFixed(2)),
  matched: h.matchedTerms.slice(0, MAX_MATCHED_TERMS),
});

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
    
    const keyword =
      typeof rawKeyword === "string" && rawKeyword.trim() !== ""
        ? rawKeyword.trim()
        : DEFAULT_DEMO_KEYWORD;

    const status = getCorpusStatus();
    const digest = getFleetDigest();
    const hits = searchEngines(keyword, MAX_SAMPLE_HITS);

    const sampleHits = hits.map(formatSampleHit);

    return NextResponse.json({ ok: true, keyword, status, digest, sampleHits });
  } catch (e) {
    const error = e instanceof Error ? e : new Error("Unknown corpus read failure during request processing.");
    console.error("Corpus API Error:", error.message, error.stack);
    return NextResponse.json(
      { ok: false, error: "Internal server error while accessing corpus data." },
      { status: 500 }
    );
  }
}