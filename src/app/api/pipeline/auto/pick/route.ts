import { NextResponse } from "next/server";
import {
  listTargetTree,
  fetchTargetFile,
  getRepoDefaultBranch,
  type TargetTreeFile,
} from "@/lib/pipeline/target/target-github";
import {
  normalizeTargetRepo,
  validTargetRepoFormat,
  validTargetBranchFormat,
  resolveTargetToken,
} from "@/lib/pipeline/target/target-store";
import { getUsableToken } from "@/lib/pipeline/api/github-helpers";
import { scanTargetContent } from "@/lib/pipeline/target/target-scan";
import {
  rankCandidateFiles,
  pickBestFileToRefactor,
  DEFAULT_PICK_FETCH_COUNT,
  MAX_PICK_FETCH_COUNT,
  PICK_SCAR_EXCLUDE_ATTEMPTS,
  type FileScan,
  type ScarCooldownMap,
} from "@/lib/pipeline/core/auto-picker";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/pipeline/auto/pick — phase 1 of the one-click gauntlet.
 *
 * Resolve repo+branch → list the tree → rank mutable candidates by pure
 * path/size heuristics → fetch + static-scan the shortlist → return the
 * highest-signal file (its content rides back to the client, which then
 * feeds /api/pipeline/run — the same stateless round-trip the manual
 * runner uses).
 *
 * Token: client PAT → sealed [CONFIG] push-target PAT → anonymous.
 */
/**
 * Unresolved gauntlet scars for this target repo: filePath -> highest
 * active attempt count. Feeds pickBestFileToRefactor's rotation so the
 * auto-runner stops re-picking a file the AST/review gates keep rejecting
 * (attempt #6 of the same file was pure quota burn). Only ACTIVE scars
 * count — the finish route resolves them on success, which naturally
 * lifts the cooldown. Fail-open on any DB hiccup: an empty map just means
 * the picker behaves exactly as before the rotation existed.
 */
async function loadScarCooldown(repo: string): Promise<ScarCooldownMap> {
  try {
    const scars = await db.postmortem.findMany({
      where: { targetRepo: repo, status: "active" },
      select: { filePath: true, attempts: true },
    });
    const map: ScarCooldownMap = new Map();
    for (const s of scars) {
      const prev = map.get(s.filePath) ?? 0;
      if (s.attempts > prev) map.set(s.filePath, s.attempts);
    }
    // The picker also applies the threshold internally; this trim just
    // keeps the map honest about what it carries.
    for (const [p, n] of map) {
      if (n < PICK_SCAR_EXCLUDE_ATTEMPTS) map.delete(p);
    }
    return map;
  } catch (e) {
    console.error(`[api/pipeline/auto/pick] Database error while loading scar cooldown for ${repo}:`, e instanceof Error ? e.message : String(e));
    return new Map();
  }
}

/**
 * Safely extracts and normalizes the target repository name from the request body.
 * @param body The parsed request body.
 * @returns The normalized repository string or null if extraction fails.
 */
function getRepoIdentifier(body: { repo?: string; branch?: string; token?: string; maxFetch?: number }): string | null {
  if (typeof body.repo === "string" && body.repo.trim().length > 0) {
    const normalized = normalizeTargetRepo(body.repo.trim());
    if (validTargetRepoFormat(normalized)) {
      return normalized;
    }
  }
  return null;
}

export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope ({ ok:false, error }) instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as {
      repo?: string;
      branch?: string;
      token?: string;
      maxFetch?: number;
    } | null;

    if (!body) {
      return NextResponse.json(
        { ok: false, error: "request body must be a JSON object" },
        { status: 400 }
      );
    }

    const repo = getRepoIdentifier(body);
    if (!repo) {
      return NextResponse.json(
        { ok: false, error: 'Missing or invalid target repository format in request body.' },
        { status: 400 }
      );
    }

    const token = getUsableToken(typeof body.token === "string" ? body.token : undefined)
      ?? (await resolveTargetToken());

    // Branch: explicit (validated) → repo default.
    let branch: string | null = null;
    if (typeof body.branch === "string" && body.branch.trim().length > 0) {
      if (!validTargetBranchFormat(body.branch.trim())) {
        return NextResponse.json(
          { ok: false, error: `Invalid branch "${body.branch}"` },
          { status: 400 }
        );
      }
      branch = body.branch.trim();
    } else {
      branch = await getRepoDefaultBranch(repo, token);
      if (!branch) {
        return NextResponse.json(
          { ok: false, error: `Could not resolve default branch for ${repo} (private repo without a token? 404?)` },
          { status: 404 }
        );
      }
    }

    const treeRes = await listTargetTree(repo, branch, token);
    if (!treeRes.ok) {
      return NextResponse.json({ ok: false, error: treeRes.error }, { status: 502 });
    }

    const ranked = rankCandidateFiles(treeRes.tree.files as TargetTreeFile[]);
    if (ranked.length === 0) {
      return NextResponse.json(
        {
          ok: false,
          error:
            `no analyzable candidates in ${repo}@${branch} — the gauntlet only refactors TypeScript/JavaScript (need .ts/.tsx/.js/.jsx, non-test, non-protected, 400B–100KB; checked ${treeRes.tree.files.length} tree entries). ` +
            `If this is a non-TS/JS repo (Python, Go, Rust, etc.), use 'autofork scan' instead — auto-fork distills LESSONS from any source language. ` +
            `The gauntlet's gates (AST diff, in-memory typecheck) are TS-specific and can't refactor other languages.`,
        },
        { status: 422 }
      );
    }

    // audit 2026-12-10 (maxFetch type guard): a non-numeric maxFetch
    // (e.g. the string "9") made Math.min → NaN → slice(0, NaN) → [] →
    // a misleading "could not fetch any files" 502. Only a finite number
    // is honored; anything else falls back to the default.
    const maxFetch =
      typeof body.maxFetch === "number" && Number.isFinite(body.maxFetch)
        ? body.maxFetch
        : DEFAULT_PICK_FETCH_COUNT;
    const fetchCount = Math.max(
      1,
      Math.min(MAX_PICK_FETCH_COUNT, maxFetch)
    );
    const shortlist = ranked.slice(0, fetchCount);

    // Fetch + scan the shortlist. Parallelize fetches for performance.
    const fetchPromises = shortlist.map(cand =>
      fetchTargetFile(repo, cand.path, branch, token).then(fres => ({ cand, fres }))
    );

    const results = await Promise.allSettled(fetchPromises);

    const scans: FileScan[] = [];
    let firstFetchError: string | null = null;

    for (const result of results) {
      if (result.status === 'fulfilled') {
        const { cand, fres } = result.value;
        if (!fres.ok) {
          if (!firstFetchError) firstFetchError = `${cand.path}: ${fres.error}`;
          continue;
        }
        scans.push({ path: cand.path, findings: scanTargetContent(cand.path, fres.file.content) });
      } else {
        // Handle promise rejection (e.g., network failure before HTTP response)
        if (!firstFetchError) firstFetchError = `Fetch promise rejected for ${result.reason instanceof Error ? result.reason.message : 'unknown error'}`;
      }
    }

    if (scans.length === 0) {
      return NextResponse.json(
        {
          ok: false,
          error: `could not fetch any of the ${shortlist.length} shortlisted files — ${firstFetchError}`,
        },
        { status: 502 }
      );
    }

    const decision = pickBestFileToRefactor(scans, { scarCooldown: await loadScarCooldown(repo) });
    if (!decision) {
      return NextResponse.json(
        { ok: false, error: "shortlist scan produced no decision" },
        { status: 500 }
      );
    }

    // The scans deliberately didn't keep N×100KB of content in memory —
    // one extra fetch of the chosen file only.
    const winRes = await fetchTargetFile(repo, decision.path, branch, token);
    if (!winRes.ok) {
      return NextResponse.json(
        { ok: false, error: `winner re-fetch failed for ${decision.path}: ${winRes.error}` },
        { status: 502 }
      );
    }

    return NextResponse.json({
      ok: true,
      repo,
      branch,
      pick: {
        path: decision.path,
        size: winRes.file.size,
        blobSha: winRes.file.blobSha,
        content: winRes.file.content,
        score: decision.score,
        findings: decision.summary.map((s) => ({ kind: s.kind, count: s.count })),
        fallback: decision.fallback,
        reason: decision.reason,
      },
      meta: {
        candidatesRanked: ranked.length,
        candidatesFetched: scans.length,
        treeTruncated: treeRes.tree.truncated,
        totalTreeFiles: treeRes.tree.files.length,
      },
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/pipeline/auto/pick]", err);
    return NextResponse.json(
      { ok: false, error: "internal error — see server log" },
      { status: 500 }
    );
  }
}