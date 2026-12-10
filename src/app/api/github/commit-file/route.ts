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
 * Helper to fetch SHA from a specific ref (branch/tag).
 */
async function fetchShaFromRef(
  repo: string,
  refName: string,
  headers: { Authorization: string; Accept: string; "User-Agent": string }
): Promise<string> {
  const res = await fetch(
    `https://api.github.com/repos/${repo}/git/ref/heads/${encodeURIComponent(refName)}`,
    { headers }
  );
  if (res.status === 404) {
    throw new Error(`Reference ${refName} not found in repository ${repo}.`);
  }
  if (!res.ok) {
    const errorBody = await res.json().catch(() => ({ message: "Unknown error" }));
    throw new Error(`GitHub API error fetching ref ${refName} for ${repo}: Status ${res.status}. Details: ${errorBody.message || 'No details provided'}`);
  }
  const data = (await res.json()) as { object?: { sha?: string } };
  const sha = data.object?.sha;
  if (!sha) {
    throw new Error(`SHA not found in response for ref ${refName} in ${repo}.`);
  }
  return sha;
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
  if (refRes.status !== 404) {
    // Unexpected error when checking existence
    console.error(`Failed to check branch existence for ${repo}/${branch}: Status ${refRes.status}`);
    return false;
  }

  let baseSha: string | null = null;

  // 1. Try explicit baseBranch if provided
  if (baseBranch) {
    try {
      baseSha = await fetchShaFromRef(repo, baseBranch, headers);
      return await createBranchRef(repo, branch, baseSha, headers);
    } catch (e) {
      console.error(`Error fetching base branch ${baseBranch} for ${repo}:`, e instanceof Error ? e.message : String(e));
    }
  }

  // 2. If baseBranch failed or wasn't provided, fetch repo details to find default branch
  const repoRes = await fetch(`https://api.github.com/repos/${repo}`, { headers });
  if (!repoRes.ok) {
    console.error(`Failed to fetch repo details for ${repo}: Status ${repoRes.status}`);
    return false;
  }
  const repoData = (await repoRes.json()) as { default_branch?: string };
  const def = repoData.default_branch;

  if (def) {
    // 3. Try default branch SHA
    try {
      baseSha = await fetchShaFromRef(repo, def, headers);
      return await createBranchRef(repo, branch, baseSha, headers);
    } catch (e) {
      console.error(`Error fetching default branch ${def} for ${repo}:`, e instanceof Error ? e.message : String(e));
    }
  }

  // If we reached here, no valid base SHA could be determined
  console.error(`Could not determine a valid base SHA for branch creation in ${repo}.`);
  return false;
}

async function createBranchRef(
  repo: string,
  branch: string,
  baseSha: string,
  headers: { Authorization: string; Accept: string; "User-Agent": string }
): Promise<boolean> {
  const createRes = await fetch(`https://api.github.com/repos/${repo}/git/refs`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
  });
  return createRes.ok;
}

export async function POST(req: Request) {
  let body: CommitFileRequest;
  try {
    body = (await req.json()) as CommitFileRequest;
  } catch (e) {
    console.error("[api/github/commit-file] Failed to parse request body:", e);
    return NextResponse.json(
      { error: "Invalid JSON format in request body" },
      { status: 400 }
    );
  }
    
  if (!body.repo || !body.path || !body.branch || typeof body.content !== "string" || !body.message) {
    return NextResponse.json(
      { error: "repo, path, branch, content (string, may be empty), and message are required" },
      { status: 400 }
    );
  }
    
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
}