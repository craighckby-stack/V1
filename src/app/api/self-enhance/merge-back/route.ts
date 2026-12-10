import { NextResponse } from "next/server";
import {
  analyzeMergeBack,
  executeMergeBack,
  listMergeBackCandidates,
} from "@/lib/pipeline/autonomous/merge-back";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Extracts the branch parameter from the request URL search parameters.
 * @param req The incoming Request object.
 * @returns The branch string if present, otherwise null.
 */
function getBranchFromUrl(req: Request): string | null {
  const url = new URL(req.url);
  return url.searchParams.get("branch");
}

/**
 * Safely extracts the branch from the request URL, returning null if not present.
 * @param req The incoming Request object.
 * @returns The branch string or null.
 */
function getPlanFromUrl(req: Request): string | null {
  return getBranchFromUrl(req);
}

/**
 * GET /api/self-enhance/merge-back
 *   Returns the list of retained loop-NN branches with a per-branch
 *   merge-back summary (sha, subject, commits ahead of main, src/ files
 *   delta). Read-only — safe for the UI to poll.
 *
 * GET /api/self-enhance/merge-back?branch=loop-198
 *   Returns the full merge-back PLAN for that branch (source files to
 *   change, main-only files, conflicts-if-merged). Read-only.
 *
 * POST /api/self-enhance/merge-back  { branch, strategy, push? }
 *   Executes the merge-back. Typecheck-gated (tsc --noEmit runs AFTER
 *   staging; if it fails, the commit never lands and the working tree is
 *   restored). `strategy: "dry-run"` is a safe preview. `strategy:
 *   "theirs-for-source"` brings src/ files forward, keeps main's metadata.
 *   `push: true` also pushes main to origin (default off — the operator
 *   pushes via the existing [PUSH] UI so the merge stays reversible).
 *
 * WHY: the loop creates a new loop-NN branch per mutation but has no path
 * back to main — after 198 cycles main was 35 mutations behind loop-198
 * and the running system wasn't benefiting from its own recent
 * self-enhancements. This route is the reviewed, gated catch-up path.
 */
export async function GET(req: Request) {
  try {
    const branch = getPlanFromUrl(req);
    if (branch) {
      const plan = analyzeMergeBack(branch);
      if (!plan) {
        return NextResponse.json(
          { ok: false, error: `Merge-back plan for branch ${branch} could not be generated. Check if the branch exists or has remote tracking.` },
          { status: 404 },
        );
      }
      return NextResponse.json({ ok: true, plan });
    }
    const candidates = await listMergeBackCandidates();
    return NextResponse.json({ ok: true, candidates, count: candidates.length });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/self-enhance/merge-back:GET]", err);
    return NextResponse.json(
      { ok: false, error: "internal error while fetching merge-back candidates or plan — see server log" },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  try {
    let body: { branch?: unknown; strategy?: unknown; push?: unknown } = {};
    try {
      body = (await req.json()) as { branch?: unknown; strategy?: unknown; push?: unknown };
    } catch {
      return NextResponse.json(
        { ok: false, error: "invalid JSON body — expected { branch, strategy, push? }" },
        { status: 400 },
      );
    }
    const branch = typeof body.branch === "string" ? body.branch : null;
    if (!branch) {
      return NextResponse.json(
        { ok: false, error: "missing 'branch' parameter in request body (e.g. \"loop-198\")" },
        { status: 400 },
      );
    }
    const validStrategies = ["theirs-for-source", "dry-run"];
    const strategy =
      validStrategies.includes(body.strategy as string)
        ? body.strategy as "theirs-for-source" | "dry-run"
        : "dry-run"; // Default to dry-run if strategy is missing or invalid.
    const push = body.push === true;

    const result = await executeMergeBack(branch, { strategy, push });
    return NextResponse.json(result);
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client
    // (merge-back drives git — the raw text carried command stderr).
    console.error("[api/self-enhance/merge-back:POST]", err);
    return NextResponse.json(
      { ok: false, error: "internal error during merge-back execution — see server log" },
      { status: 500 },
    );
  }
}