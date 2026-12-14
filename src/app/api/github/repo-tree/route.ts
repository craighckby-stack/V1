import { NextResponse } from "next/server";
import { REPO_REGEX } from "@/lib/api/validate";
import { getUsableToken, fetchGithubTreeFull } from "@/lib/pipeline/api/github-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CODE_EXT_REGEX = /\.(ts|tsx|js|jsx|json|md|py|go|rs|css|html|yaml|yml|sh|sql)$/i;
const IGNORED_DIR_REGEX = /^(node_modules|\.git|\.next|dist|build|coverage)\//i;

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

    // fetchGithubTreeFull (2026-12-14): GitHub's ?recursive=1 truncates at
    // 100k entries / 7 MB (flag truncated:true) — the old single-call code
    // returned only that prefix and big repos silently lost files ("not
    // accessing all files"). The helper detects truncation and walks
    // subdirectories one request per dir (bounded 200k entries / 60
    // requests), reporting honestly if even that had to stop. The old
    // parallel main+master probe burned 2x requests AND both could
    // truncate independently; now: try the requested branch, fall back to
    // master only on explicit miss.
    let result = await fetchGithubTreeFull(body.repo, branch, token);
    let resolvedBranch = branch;

    if (!result.ok && branch === "main") {
      result = await fetchGithubTreeFull(body.repo, "master", token);
      if (result.ok) resolvedBranch = "master";
    }

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status || 500 }
      );
    }

    const files: RepoFileEntry[] = result.result.tree
      .filter((item) => item.type === "blob")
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
      truncated: result.result.truncated,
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