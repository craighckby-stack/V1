/**
 * Target-mode configuration API.
 *
 * GET    → { ok, config, lastRun }        (public view — never a token)
 * POST   → set { repo, branch? }; verifies the repo is reachable before
 *          saving so a typo never becomes a silently-broken target
 * DELETE → disconnect (idempotent)
 *
 * Mutating verbs are gated by middleware.ts (x-loop-key), same as every
 * other mutating route in the system.
 */

import { NextResponse } from "next/server";
import {
  getTargetConfig,
  setTargetConfig,
  clearTargetConfig,
  getTargetLastRun,
  resolveTargetToken,
} from "@/lib/pipeline/target/target-store";
import { getRepoDefaultBranch } from "@/lib/pipeline/target/target-github";
import { REPO_REGEX } from "@/lib/api/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function validateRepoFormat(repo: string): boolean {
  // audit 2026-12-10 (defense in depth): `repo.includes("/")` accepted
  // "a/b/c", "/x", "x/" and friends. Use the shared strict owner/name
  // REPO_REGEX — target-store re-validates on save anyway.
  return REPO_REGEX.test(repo);
}

// audit 2026-12-09: isTargetConfigured/isRepoConfigured moved to
// @/lib/pipeline/target/target-store — non-handler exports from a route.ts
// fail Next's route-type validation on build, and the route's
// isRepoConfigured indexed the config object BY the repo string (always
// undefined → false for the very repo it was configured with). The store
// copies implement the correct semantics.

export async function GET() {
  const [config, lastRun] = await Promise.all([getTargetConfig(), getTargetLastRun()]);
  return NextResponse.json({ ok: true, config, lastRun });
}

export async function POST(req: Request) {
  let body: { repo?: string; branch?: string };
  let repoContext: string = 'unknown';

  try {
    // audit 2026-12-10: malformed JSON → 400 (was: thrown into the 500
    // catch with raw SyntaxError text).
    body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return NextResponse.json({ ok: false, error: "Request body must be a valid JSON object." }, { status: 400 });
    }
    
    if (!body.repo || typeof body.repo !== "string") {
      // repoContext remains 'unknown' or is set to 'missing_repo' for logging context
      repoContext = body.repo || 'missing_repo'; 
      return NextResponse.json({ ok: false, error: "repo is required (owner/name)" }, { status: 400 });
    }
    
    repoContext = body.repo;

    // Validate repo format (should be in owner/name format)
    if (!validateRepoFormat(body.repo)) {
      return NextResponse.json({ 
        ok: false, 
        error: "repo must be in 'owner/name' format" 
      }, { status: 400 });
    }
    
    // Validate branch parameter if provided
    if (body.branch !== undefined && typeof body.branch !== "string") {
      return NextResponse.json({ ok: false, error: "branch must be a string if provided" }, { status: 400 });
    }

    // Resolve token first to ensure we have authentication before any validation
    const token = await resolveTargetToken();
    if (!token) {
      return NextResponse.json(
        {
          ok: false,
          error: `No GitHub token available to verify repo ${body.repo}. Please configure a token first.`,
        },
        { status: 422 }
      );
    }

    // Verify reachability FIRST: a typo'd repo or a private repo with no
    // usable token should never become a silently-broken target. The
    // default branch is persisted as the base ref unless the operator
    // pinned one explicitly.
    
    // Check default branch using the resolved token before attempting to save
    const defaultBranch = await getRepoDefaultBranch(body.repo, token);

    if (!defaultBranch) {
      // Do not save config if repo is unreachable/unverifiable.
      return NextResponse.json(
        {
          ok: false,
          error: `Repo ${body.repo} not reachable (missing, private without a usable token, or GitHub unreachable). Not saved.`,
        },
        { status: 422 }
      );
    }

    // Now that reachability is confirmed, save the configuration
    const config = await setTargetConfig(body.repo, body.branch ?? defaultBranch);

    return NextResponse.json({ ok: true, config, defaultBranch });

  } catch (err) {
    // audit 2026-12-10: full detail server-side, sanitized message to the
    // client (the raw err.message — DB/store internals — used to ride
    // along). Input validation (missing repo) is handled above (400).
    console.error("[api/target/config]", err);
    if (err instanceof Error) {
      return NextResponse.json({ ok: false, error: `Configuration update failed for repo ${repoContext} — see server log` }, { status: 500 });
    }
    // Handle non-Error objects gracefully
    return NextResponse.json({ ok: false, error: "An unknown system error occurred during configuration update." }, { status: 500 });
  }
}

export async function DELETE(): Promise<NextResponse<{ ok: boolean; had: boolean; }>> {
  const had = await clearTargetConfig();
  return NextResponse.json({ ok: true, had });
}