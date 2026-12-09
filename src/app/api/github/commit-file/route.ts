import { NextResponse } from "next/server";
import { getUsableToken } from "@/lib/pipeline/api/github-helpers";
import { REPO_REGEX } from "@/lib/api/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface CommitFileRequest {
  repo: string;
  path: string;
  branch: string;
  content: string;
  message: string;
  sha?: string;
  token?: string;
  /** Optional base branch — when `branch` does not exist yet, it is
   *  created from this branch's HEAD before the commit (rea-revival
   *  stage-5 dispatch: evolution branches are born on first push). */
  baseBranch?: string;
}

interface GitHubCommitResponse {
  content?: { sha?: string; path?: string };
  commit?: { sha?: string };
  message?: string;
}

/**
 * Ensure `branch` exists on the repo; if missing, create it from
 * `baseBranch`'s HEAD (falling back to the repo's default branch).
 * Returns true when the branch exists (or was created); false when it
 * could not be ensured — in that case the caller proceeds to the PUT
 * anyway so GitHub's own error surfaces to the client.
 */
async function ensureBranch(
  repo: string,
  branch: string,
  baseBranch: string | undefined,
  token: string
): Promise<boolean> {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "Architecture-Helper-Pipeline",
  };

  // Already exists? Nothing to do.
  const refRes = await fetch(
    `https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    { headers }
  );
  if (refRes.ok) return true;
  if (refRes.status !== 404) return false; // unexpected — let the PUT surface it

  // Resolve the base SHA: explicit baseBranch first, else the default branch.
  let baseSha: string | null = null;
  if (baseBranch) {
    const baseRes = await fetch(
      `https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
      { headers }
    );
    if (baseRes.ok) {
      const baseData = (await baseRes.json()) as { object?: { sha?: string } };
      baseSha = baseData.object?.sha ?? null;
    }
  }
  if (!baseSha) {
    const repoRes = await fetch(`https://api.github.com/repos/${repo}`, { headers });
    if (!repoRes.ok) return false;
    const repoData = (await repoRes.json()) as { default_branch?: string };
    const def = repoData.default_branch;
    if (!def) return false;
    const defRes = await fetch(
      `https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(def)}`,
      { headers }
    );
    if (!defRes.ok) return false;
    const defData = (await defRes.json()) as { object?: { sha?: string } };
    baseSha = defData.object?.sha ?? null;
  }
  if (!baseSha) return false;

  const createRes = await fetch(`https://api.github.com/repos/${repo}/git/refs`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
  });
  return createRes.ok;
}

export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body previously threw a raw
    // SyntaxError → 500 with internal text. Catch the parse failure and
    // answer the route's normal 400 envelope instead.
    const body = (await req.json().catch(() => null)) as CommitFileRequest | null;
    // Audit 2, item 17: `!body.content` rejected the legitimate empty-string
    // file (a valid thing to commit). Type-check instead of truthiness.
    if (!body || !body.repo || !body.path || !body.branch || typeof body.content !== "string" || !body.message) {
      return NextResponse.json(
        { error: "repo, path, branch, content (string, may be empty), and message are required" },
        { status: 400 }
      );
    }
    // audit 2026-12-09: repo format + path/branch encoding. These routes were
    // documented users of REPO_REGEX (validate.ts's own comment) but never
    // validated — `repo = "../../x"` re-normalizes inside the GitHub URL and
    // reshapes the request to a different API endpoint. (Path segments are
    // encoded below; GitHub's contents API expects slash-separated paths,
    // so ONLY the segments are encoded, never the separators.)
    if (!REPO_REGEX.test(body.repo)) {
      return NextResponse.json(
        { error: "repo must be owner/repo (alphanumeric, ., _, - only)" },
        { status: 400 }
      );
    }

    const token = getUsableToken(body.token);
    if (!token) {
      return NextResponse.json(
        { error: "A valid GitHub token is required to commit files" },
        { status: 401 }
      );
    }

    // Evolution-branch support: if the target branch doesn't exist yet,
    // create it from baseBranch (or the default branch) before committing.
    // Fail-open by design: on an unexpected GitHub error we still attempt
    // the PUT below so the real failure reaches the client.
    await ensureBranch(body.repo, body.branch, body.baseBranch, token);

    const encodedPath = body.path.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${encodeURIComponent(body.repo)}/contents/${encodedPath}`;
    const payload: Record<string, unknown> = {
      message: body.message,
      content: Buffer.from(body.content).toString("base64"),
      branch: body.branch,
    };
    if (body.sha) {
      payload.sha = body.sha;
    }

    const res = await fetch(url, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "Architecture-Helper-Pipeline",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = (await res.json().catch(() => ({}))) as GitHubCommitResponse;
    return NextResponse.json(data, { status: res.status });
  } catch (err) {
    // audit 2026-12-10: the raw error text (internal paths, GitHub SDK
    // details) used to ride to the client. Full detail stays server-side.
    console.error("[api/github/commit-file]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}
