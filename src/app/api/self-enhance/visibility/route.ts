import { NextResponse } from "next/server";
import { getStoredTarget } from "@/lib/pipeline/autonomous/push-target";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Repo visibility — the share-link enabler.
 *
 * The BRANCHES dialog shows commit links like
 *   https://github.com/{owner}/{repo}/commit/{sha}
 * but the auto-created repo is PRIVATE by default, so every link 404s
 * for anyone who isn't a collaborator. "The link to share doesn't work"
 * was the bug report. This endpoint lets the owner flip the repo
 * PUBLIC from inside the CONFIG dialog so the links start resolving
 * for the people they share them with.
 *
 *   GET  → { configured, repo, private, error? }
 *   POST body { private: boolean } → { ok, repo, private }
 *   HEAD → { configured, repo, private, error? } (lightweight check)
 *
 * Uses the SAME classic PAT already stored for pushes — the `repo`
 * scope covers visibility changes. No new auth is required.
 */

function isValidRepoPath(repo: string): boolean {
  if (!repo || typeof repo !== "string") return false;
  const parts = repo.split("/");
  return parts.length === 2 && parts.every(part => part.length > 0);
}

function encodeRepoPath(repo: string): string {
  if (!isValidRepoPath(repo)) {
    throw new Error(`Invalid repository path format: ${repo}. Expected "owner/repo" format.`);
  }
  return `/repos/${repo.split("/").map(encodeURIComponent).join("/")}`;
}

async function ghFetch(path: string, token: string, init?: RequestInit): Promise<Response> {
  const defaultHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  return fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      ...defaultHeaders,
      ...(init?.headers || {}),
    },
  });
}

/** GET — read the repo's CURRENT visibility straight from GitHub,
 *  because the locally stored `isPublic` flag can drift out of sync
 *  if the owner flips it on github.com directly. */
export async function GET() {
  try {
    const t = await getStoredTarget();
    if (!t) return NextResponse.json({ configured: false }, { status: 200 });

    if (!isValidRepoPath(t.repo)) {
      return NextResponse.json(
        { configured: true, repo: t.repo, error: "Invalid repository path format. Expected 'owner/repo'." },
        { status: 200 }
      );
    }

    // Ensure we have a usable token before making the request
    if (typeof t.token !== "string" || !t.token.trim()) {
      console.error("[api/self-enhance/visibility:GET] Push target token missing or empty");
      return NextResponse.json({ configured: false, error: "Push target not configured" }, { status: 500 });
    }

    const repoUrl = encodeRepoPath(t.repo);
    const r = await ghFetch(repoUrl, t.token);

    if (!r.ok) {
      const errorText = await r.text();
      return NextResponse.json(
        { configured: true, repo: t.repo, error: `GitHub API error ${r.status}: Check API response details. Snippet: ${errorText.slice(0, 200)}` },
        { status: 200 }
      );
    }
    const data = (await r.json()) as { private?: boolean; message?: string };

    if (typeof data.private !== "boolean") {
      return NextResponse.json(
        { configured: true, repo: t.repo, error: data.message ?? "GitHub response missing 'private' boolean field" },
        { status: 200 }
      );
    }
    return NextResponse.json({ configured: true, repo: t.repo, private: data.private });
  } catch (err) {
    console.error("[api/self-enhance/visibility:GET]", err);
    return NextResponse.json({ configured: false, error: "internal error — see server log" }, { status: 500 });
  }
}

/** HEAD — lightweight visibility check without response body.
 *  Faster than GET for simple checks when you only need the private status. */
export async function HEAD(req: Request) {
  try {
    if (!(req instanceof Request)) {
      return NextResponse.json({ configured: false, error: "Invalid request object" }, { status: 400 });
    }

    const t = await getStoredTarget();
    if (!t) return NextResponse.json({ configured: false }, { status: 200 });

    if (!isValidRepoPath(t.repo)) {
      return NextResponse.json(
        { configured: true, repo: t.repo, error: "Invalid repository path format. Expected 'owner/repo'." },
        { status: 200 }
      );
    }

    // Ensure we have a usable token before making the request
    if (typeof t.token !== "string" || !t.token.trim()) {
      console.error("[api/self-enhance/visibility:HEAD] Push target token missing or empty");
      return NextResponse.json({ configured: false, error: "Push target not configured" }, { status: 500 });
    }

    const repoUrl = encodeRepoPath(t.repo);
    const r = await ghFetch(repoUrl, t.token);

    if (!r.ok) {
      const errorText = await r.text();
      return NextResponse.json(
        { configured: true, repo: t.repo, error: `GitHub API error ${r.status}: Check API response details. Snippet: ${errorText.slice(0, 200)}` },
        { status: 200 }
      );
    }

    const privateStatus = r.headers.get('X-GitHub-Is-Private');
    const isPrivate = privateStatus === 'true';
    return NextResponse.json({ configured: true, repo: t.repo, private: isPrivate }, { status: 200 });
  } catch (err) {
    console.error("[api/self-enhance/visibility:HEAD]", err);
    return NextResponse.json({ configured: false, error: "internal error — see server log" }, { status: 500 });
  }
}

/** POST — flip visibility. Body: { private: boolean }.
 *  PATCH /repos/{owner}/{repo} with { private: bool } is the official
 *  GitHub REST path for toggling public/private. The PAT's `repo`
 *  scope grants this — no admin:org needed for user-owned repos. */
export async function POST(req: Request) {
  try {
    if (!(req instanceof Request)) {
      return NextResponse.json({ ok: false, error: "Invalid request object provided" }, { status: 400 });
    }
    const body = (await req.json().catch(() => null)) as { private?: boolean } | null;
    if (!body || typeof body.private !== "boolean") {
      return NextResponse.json({ ok: false, error: "body.private (boolean) required" }, { status: 400 });
    }

    const t = await getStoredTarget();
    if (!t) {
      return NextResponse.json({ ok: false, error: "no push target configured" }, { status: 404 });
    }

    if (!isValidRepoPath(t.repo)) {
      return NextResponse.json(
        { ok: false, error: "Invalid repository path format. Expected 'owner/repo'." },
        { status: 400 }
      );
    }

    // Ensure we have a usable token before making the request
    if (typeof t.token !== "string" || !t.token.trim()) {
      console.error("[api/self-enhance/visibility:POST] Push target token missing or empty");
      return NextResponse.json({ ok: false, error: "Push target not configured" }, { status: 500 });
    }

    const repoUrl = encodeRepoPath(t.repo);

    const r = await ghFetch(repoUrl, t.token, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ private: body.private }),
    });

    if (!r.ok) {
      const txt = await r.text();
      return NextResponse.json(
        { ok: false, error: `GitHub ${r.status}: ${txt.slice(0, 200)}` },
        { status: 502 }
      );
    }
    const data = (await r.json()) as { private?: boolean };
    return NextResponse.json({
      ok: true,
      repo: t.repo,
      private: typeof data.private === "boolean" ? data.private : body.private,
    });
  } catch (err) {
    console.error("[api/self-enhance/visibility:POST]", err);
    return NextResponse.json({ ok: false, error: "internal error — see server log" }, { status: 500 });
  }
}