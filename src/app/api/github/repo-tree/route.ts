import { NextResponse } from "next/server";
import { REPO_REGEX } from "@/lib/api/validate";
import { getUsableToken, githubHeaders, repoApiBase } from "@/lib/pipeline/api/github-helpers";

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
  tree: GitHubTreeEntry[] | null;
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
    const body = (await req.json().catch(() => null)) as RepoTreeRequest | null;
    if (!body || !body.repo) {
      return NextResponse.json(
        { error: "repo is required (format: owner/name)" },
        { status: 400 }
      );
    }
    if (!REPO_REGEX.test(body.repo)) {
      return NextResponse.json({ error: "repo must be owner/repo (alphanumeric, ., _, - only)" }, { status: 400 });
    }
    
    const branch = body.branch || "main";
    const token = getUsableToken(body.token);

    const mainUrl = `https://api.github.com/${repoApiBase(body.repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`;
    const masterUrl = `https://api.github.com/${repoApiBase(body.repo)}/git/trees/master?recursive=1`;

    // Fetch both potentially relevant branches in parallel to reduce latency
    const [mainRes, masterRes] = await Promise.all([
      fetch(mainUrl, { headers: githubHeaders(token) }),
      fetch(masterUrl, { headers: githubHeaders(token) }),
    ]);

    let res = mainRes;
    let resolvedBranch = branch;

    // If main failed and the requested branch was 'main', check master as fallback
    if (!mainRes.ok && branch === "main" && masterRes.ok) {
      res = masterRes;
      resolvedBranch = "master";
    }
    // If the requested branch was 'master' and mainRes was not ok, we rely on masterRes status
    // If the requested branch was something else, we rely solely on mainRes status (which is the requested branch)


    if (!res.ok) {
      return NextResponse.json(
        { error: `GitHub tree fetch failed (HTTP ${res.status})` },
        { status: res.status }
      );
    }

    const data = (await res.json()) as GitHubTreeResponse;
    
    if (!data.tree) {
        return NextResponse.json(
            { error: "Unexpected response format from GitHub: 'tree' field is null or missing." },
            { status: 500 }
        );
    }
    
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
        isCodeFile: true,
      }));

    return NextResponse.json({
      files,
      totalCount: files.length,
      truncated: data.truncated ?? false,
      resolvedBranch,
    });
  } catch (err) {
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