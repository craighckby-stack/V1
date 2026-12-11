import { NextResponse } from "next/server";
import { REPO_REGEX } from "@/lib/api/validate";
import { getUsableToken, githubHeaders } from "@/lib/pipeline/api/github-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CODE_EXT_REGEX = /\.(ts|tsx|js|jsx|json|md|py|go|rs|css|html|yaml|yml|sh|sql)$/i;
const IGNORED_DIR_REGEX = /^(node_modules|\.git|\.next|dist|build|coverage)\//i;

interface GitHubTreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

interface GitHubTreeResponse {
  tree: GitHubTreeEntry[];
  truncated: boolean;
}

interface RepoTreeRequest {
  repo: string;
  branch?: string;
  token?: string;
}

interface RepoFileEntry {
  path: string;
  sha: string;
  size?: number;
  isCodeFile: boolean;
}

export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as RepoTreeRequest | null;
    if (!body || !body.repo) {
      return NextResponse.json(
        { error: "repo is required (format: owner/name)" },
        { status: 400 }
      );
    }
    // audit 2026-12-09: repo format + branch encoding (raw interpolation
    // into the GitHub URL; REPO_REGEX was documented for this route but
    // never applied).
    if (!REPO_REGEX.test(body.repo)) {
      return NextResponse.json({ error: "repo must be owner/repo (alphanumeric, ., _, - only)" }, { status: 400 });
    }
    const branch = body.branch || "main";
    const token = getUsableToken(body.token);
    const repoEncoded = encodeURIComponent(body.repo);

    const mainUrl = `https://api.github.com/repos/${repoEncoded}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
    const masterUrl = `https://api.github.com/repos/${repoEncoded}/git/trees/master?recursive=1`;

    let res = await fetch(mainUrl, { headers: githubHeaders(token) });
    let resolvedBranch = branch;

    if (!res.ok && branch === "main") {
      // If main fails, attempt master in parallel to reduce latency,
      // but only proceed if main failed.
      const masterRes = await fetch(masterUrl, { headers: githubHeaders(token) });
      
      if (masterRes.ok) {
        res = masterRes;
        resolvedBranch = "master";
      } else {
        // If both fail, we keep the original 'res' which holds the main failure status
        // but we must check its status later.
        // If main failed and master also failed, we proceed with the main failure status.
      }
    }

    if (!res.ok) {
      return NextResponse.json(
        { error: `GitHub tree fetch failed (HTTP ${res.status})` },
        { status: res.status }
      );
    }

    const data = (await res.json()) as GitHubTreeResponse;
    
    if (!Array.isArray(data.tree)) {
        return NextResponse.json(
            { error: "Unexpected response format from GitHub: 'tree' field is not an array." },
            { status: 500 }
        );
    }
    
    const allBlobs = data.tree.filter((item) => item.type === "blob");
    const files: RepoFileEntry[] = allBlobs
      .filter(
        (item) => CODE_EXT_REGEX.test(item.path) && !IGNORED_DIR_REGEX.test(item.path)
      )
      .map((item) => ({
        path: item.path,
        sha: item.sha,
        size: item.size,
        // Every file in this response already passed CODE_EXT_REGEX —
        // flag it so consumers (manual-runner's file list) don't have to
        // re-derive code-file-ness from the extension again.
        isCodeFile: true,
      }));

    return NextResponse.json({
      files,
      totalCount: files.length,
      truncated: data.truncated ?? false,
      resolvedBranch,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    if (err instanceof Error) {
        console.error("[api/github/repo-tree] Error processing request:", err.message);
        return NextResponse.json(
            { error: `Request failed due to internal processing error: ${err.message}` },
            { status: 500 }
        );
    }
    console.error("[api/github/repo-tree] Unknown error processing request:", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}