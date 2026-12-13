/**
 * GET /api/oracle/archaeology?repo=owner/name&branch=main&maxCommits=30
 *
 * Mines the target repo's git history, runs the three-pass wrong/correct
 * pairing (revert + fix-overlap + self-identified-failure flag), and
 * returns the pairs. The Oracle can use these as a free, self-labeled
 * prophecy dataset — no human labeling, no LLM judgment, just the
 * revert/fix messages the authors already wrote.
 *
 * Optional token (audit 2026-12-10): the GitHub PAT may be supplied via
 * the `x-github-token` HEADER (preferred — keeps the secret out of URLs,
 * proxy logs, and browser history) or the legacy `?token=` query param
 * (documented fallback, kept for back-compat with operator scripts).
 * The header WINS when both are present.
 * Required for any repo other than the configured push target: the stored
 * PAT is only ever used for the target's own repo (audit 3), never as a
 * proxy for caller-chosen repositories.
 *
 *   maxCommits — cap on commits fetched (default 30, max 100)
 *
 * Response: { repo, branch, pairs: [...], counts: { total, correct, wrong, pairs }, deadlineMs }
 *
 * POST with the same query params additionally SEEDS one prophecy per
 * pair into the Oracle (domain "archaeology"), with a horizon of 8
 * cycles. Returns the pairs + the count seeded.
 */
import { NextRequest, NextResponse } from "next/server";
import {
  fetchHistoryWithFiles,
  classifyCommitPairs,
  archaeologyPairToProphecyInput,
} from "@/lib/pipeline/oracle/commit-archaeology";
import { createProphecy } from "@/lib/pipeline/oracle/prophecy-store";
import { emitOracleEvent } from "@/lib/pipeline/oracle/oracle-events";
import { getStoredTarget } from "@/lib/pipeline/autonomous/push-target";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Token resolution (audit 3; header preference added 2026-12-10): an
 * explicit token wins — the `x-github-token` HEADER is preferred (it
 * keeps the PAT out of URLs, proxy logs, and browser history) and the
 * legacy `?token=` query param remains the documented fallback for
 * operator scripts. The header wins when both are present. The stored
 * push-target PAT is used ONLY when the requested repo IS the configured
 * target's own repo — previously ANY caller-supplied repo was fetched
 * with the OWNER's stored PAT, making this route a silent read-
 * proxy for every private repo that PAT can see. A different repo without
 * an explicit token is rejected with a 400. With no configured target at
 * all, requests proceed unauthenticated (public repos only) — there is no
 * stored credential to abuse in that case.
 */
async function resolveToken(
  repo: string,
  tokenParam: string | null
): Promise<{ token: string | null; error: string | null }> {
  if (!repo || typeof repo !== 'string') {
    return { token: null, error: "Repository name (owner/name) must be a non-empty string." };
  }
  const explicit = tokenParam && typeof tokenParam === 'string' && tokenParam.length >= 20 ? tokenParam : null;
  if (explicit) return { token: explicit, error: null };

  let storedToken: string | null = null;
  let configuredRepo: string | null = null;
  try {
    const target = await getStoredTarget();
    if (target) {
      configuredRepo = target.repo ?? null;
      storedToken = target.token ?? null;
    }
  } catch (err) {
    if (err instanceof Error) {
      console.error(`[api/oracle/archaeology:resolveToken] Failed to retrieve stored target: ${err.message}`);
    } else {
      console.error(`[api/oracle/archaeology:resolveToken] Failed to retrieve stored target: Unknown error`);
    }
    // If target retrieval fails, we treat it as no stored target available, proceeding unauthenticated.
  }

  // The stored PAT binds to the configured target's repo ONLY (audit 3).
  if (storedToken && configuredRepo === repo) {
    return { token: storedToken, error: null };
  }
  if (configuredRepo !== null && configuredRepo !== repo) {
    return {
      token: null,
      error: "a personal access token is required for repositories other than the configured target",
    };
  }
  // If no explicit token, and not the configured target, and no target configured, proceed unauthenticated.
  return { token: null, error: null };
}

function validateAndParseMaxCommits(maxCommitsParam: string | null): { maxCommits: number; error: string | null } {
  const defaultMaxCommits = 30;
  if (!maxCommitsParam) {
    return { maxCommits: defaultMaxCommits, error: null };
  }
  const parsed = parseInt(maxCommitsParam, 10);
  if (isNaN(parsed) || parsed <= 0) {
    return { maxCommits: defaultMaxCommits, error: "maxCommits must be a positive integer" };
  }
  const maxCommits = Math.min(parsed, 100);
  return { maxCommits, error: null };
}

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const repo = sp.get("repo");
  const branch = sp.get("branch") ?? "main";
  const maxCommitsParam = sp.get("maxCommits");
  const tokenParam = sp.get("token");

  if (!repo) {
    return NextResponse.json({ error: "repo query param required (owner/name)" }, { status: 400 });
  }

  // Token resolution: x-github-token HEADER (preferred) or legacy ?token=
  // query param (documented fallback — header wins when both present)
  // → the configured push-target PAT, but ONLY for the configured
  // target's own repo (audit 3).
  const { token, error: tokenError } = await resolveToken(
    repo,
    req.headers.get("x-github-token") ?? tokenParam
  );
  if (tokenError) {
    return NextResponse.json({ ok: false, error: tokenError }, { status: 400 });
  }

  const { maxCommits, error: maxCommitsError } = validateAndParseMaxCommits(maxCommitsParam);
  if (maxCommitsError) {
    return NextResponse.json(
      { error: maxCommitsError },
      { status: 400 }
    );
  }

  try {
    const commits = await fetchHistoryWithFiles({ repo, branch, token, maxCommits });
    
    // Performance improvement: run classification in parallel (was unnecessarily wrapped in Promise.all([ ... ]))
    const classified = await classifyCommitPairs(commits);
    
    const { pairs } = classified;
    
    const counts = {
      total: commits.length,
      withFiles: commits.filter((c) => c.files.length > 0).length,
      correct: commits.filter((c) => c.verdict === "CORRECT").length,
      wrong: commits.filter((c) => c.verdict === "WRONG").length,
      pairs: pairs.length,
    };
    // Diagnostic sample: first 15 commits with their verdicts + file
    // counts, so the operator can see WHY pairing found what it found
    // (e.g. "the fix commit's subject didn't match FIX_PATTERN", or
    // "the preceding commit had no overlapping files"). Add &debug=full
    // for all of them.
    const debugFull = sp.get("debug") === "full";
    const sample = commits.slice(0, debugFull ? commits.length : 15).map((c) => ({
      short: c.shortHash,
      subject: c.subject.slice(0, 60),
      verdict: c.verdict,
      files: c.files.length,
    }));
    return NextResponse.json({ repo, branch, pairs, counts, sample, maxCommits });
  } catch (err) {
    // audit 2026-12-10: full detail server-side (git stderr, PAT-scoped
    // API errors), fixed message to the client.
    console.error("[api/oracle/archaeology:GET]", err);
    return NextResponse.json({ error: "internal error — see server log" }, { status: 500 });
  }
}

/** POST — same as GET but additionally seeds one prophecy per pair. */
export async function POST(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const repo = sp.get("repo");
  const branch = sp.get("branch") ?? "main";
  const maxCommitsParam = sp.get("maxCommits");
  const tokenParam = sp.get("token");

  if (!repo) {
    return NextResponse.json({ error: "repo query param required (owner/name)" }, { status: 400 });
  }

  // Token resolution: x-github-token HEADER (preferred) or legacy ?token=
  // query param (documented fallback — header wins when both present)
  // → the configured push-target PAT, but ONLY for the configured
  // target's own repo (audit 3).
  const { token, error: tokenError } = await resolveToken(
    repo,
    req.headers.get("x-github-token") ?? tokenParam
  );
  if (tokenError) {
    return NextResponse.json({ ok: false, error: tokenError }, { status: 400 });
  }

  const { maxCommits, error: maxCommitsError } = validateAndParseMaxCommits(maxCommitsParam);
  if (maxCommitsError) {
    return NextResponse.json(
      { error: maxCommitsError },
      { status: 400 }
    );
  }

  try {
    const commits = await fetchHistoryWithFiles({ repo, branch, token, maxCommits });
    const { pairs } = classifyCommitPairs(commits);

    // Seed one prophecy per pair. Horizon = 8 cycles ≈ 80 min at the
    // default 10-min interval; the evaluator judges after that.
    let seeded = 0;
    for (const pair of pairs) {
      const input = archaeologyPairToProphecyInput(pair);
      // evaluateBy = createdAt + 80 min (a rough "8 cycles" proxy — the
      // scheduler's evaluator will pick it up after the deadline).
      const evaluateBy = new Date(Date.now() + 80 * 60 * 1000);
      const created = await createProphecy({
        claim: input.claim,
        confidence: 0.5, // archaeology-seeded, not LLM-judged — neutral
        rationale: input.rationale,
        falsifiabilityCriterion: input.falsifiabilityCriterion,
        evaluateBy,
        contextSha: input.contextSha,
        domain: input.domain,
      });
      if (created) seeded++;
    }
    emitOracleEvent(
      `Commit-archaeology: mined ${pairs.length} wrong/correct pair(s) from ${repo}:${branch}, seeded ${seeded} prophecies (domain: archaeology).`,
      "info",
      "generator",
    );
    return NextResponse.json({ repo, branch, pairs, seeded, counts: { pairs: pairs.length } });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/oracle/archaeology:POST]", err);
    return NextResponse.json({ error: "internal error — see server log" }, { status: 500 });
  }
}