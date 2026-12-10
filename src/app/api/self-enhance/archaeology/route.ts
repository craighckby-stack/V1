import { NextResponse } from "next/server";
import { runArchaeology, readArchaeologyReport } from "@/lib/pipeline/autonomous/archaeology";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Archaeology — deterministic git-history mining (CAE port).
 *
 * The loop's memory (Lesson/MutationCorpus) only accumulates from
 * RUNTIME failures. This endpoint mines the repo's own git history —
 * the pre-loop human era — with the proven 3-path detector
 * (revert / self-fail / fix-pair), seeding cross-file failure themes
 * as Lesson rows (sourceType "archaeology") and writing a per-file
 * fragility/stability report to postmortems/archaeology-report.json.
 *
 * Deterministic end to end: zero LLM calls, safe to run while the LLM
 * gate is 429-blocked (arguably the best time — quota that can't be
 * spent on mutations costs nothing to spend on memory).
 *
 *   GET                → { report | null }
 *   POST { force? }    → { ok, report }
 *
 * Lives under /api/self-enhance/ on purpose: that subtree is in
 * PROTECTED_PREFIXES, so the loop can never rewrite the endpoint that
 * feeds its own long-term memory.
 */

/**
 * Safely extracts the 'force' boolean from the request body.
 * Defaults to false if parsing fails or 'force' is missing/not strictly true.
 */
async function getForceFromRequest(req: Request): Promise<boolean> {
  try {
    const body = await req.json();
    // Only accept explicit true for force
    return body.force === true;
  } catch {
    // Empty body or parsing error is treated as default (force=false)
    return false;
  }
}

export async function GET() {
  try {
    return NextResponse.json({ report: readArchaeologyReport() });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/archaeology:GET]", err);
    return NextResponse.json({ report: null, error: "internal error — see server log" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const force = await getForceFromRequest(req);
    const report = await runArchaeology(force);
    return NextResponse.json({ ok: true, report });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/archaeology:POST]", err);
    return NextResponse.json({ ok: false, error: "internal error — see server log" }, { status: 500 });
  }
}