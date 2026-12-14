import { NextResponse } from "next/server";
import { REPO_REGEX } from "@/lib/api/validate";
import { getUsableToken, fetchGithubFileWithFallback } from "@/lib/pipeline/api/github-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface FetchFileRequest {
  repo: string;
  path: string;
  branch?: string;
  token?: string;
}

export async function POST(req: Request) {
  let body: FetchFileRequest;
  try {
    body = await req.json();
  } catch (err) {
    if (err instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON format in request body" },
        { status: 400 }
      );
    }
    // Handle other request reading errors with context
    return NextResponse.json(
      { error: `Failed to parse request body due to an unexpected stream reading error: ${String(err)}` },
      { status: 500 }
    );
  }

  // Consolidated input validation
  if (!body || typeof body.repo !== 'string' || typeof body.path !== 'string' || body.repo.length === 0 || body.path.length === 0) {
    return NextResponse.json(
      { error: "repo and path must be non-empty strings" },
      { status: 400 }
    );
  }

  if (!REPO_REGEX.test(body.repo)) {
    return NextResponse.json({ error: "repo must be owner/repo (alphanumeric, ., _, - only)" }, { status: 400 });
  }

  // Ensure branch is a non-empty string, defaulting to "main" if undefined or empty
  const branch = (body.branch && typeof body.branch === 'string' && body.branch.length > 0) ? body.branch : "main";
  const token = getUsableToken(body.token);

  // Shared fetch with the >1 MiB blob fallback (fetchGithubFileWithFallback):
  // the Contents JSON API returns HTTP 200 with encoding:"none", content:""
  // for files over 1 MiB — the old inline logic treated that shape as 404,
  // which is exactly the "big files fail" report. The helper follows the
  // blob sha to the Git Blobs API (good to 100 MiB) before giving up.
  const result = await fetchGithubFileWithFallback(body.repo, body.path, branch, token);

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  return NextResponse.json({
    content: result.file.content,
    sha: result.file.sha,
    path: body.path,
    size: result.file.size,
    via: result.file.via,
  });
}