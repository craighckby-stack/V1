import { NextResponse } from "next/server";
import { REPO_REGEX } from "@/lib/api/validate";
import { getUsableToken, githubHeaders } from "@/lib/pipeline/api/github-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface GitHubContentsResponse {
  content?: string;
  sha?: string;
  path?: string;
  encoding?: string;
}

interface FetchFileRequest {
  repo: string;
  path: string;
  branch?: string;
  token?: string;
}

export async function POST(req: Request) {
  let body: FetchFileRequest | null = null;
  try {
    body = await req.json();
  } catch (e) {
    if (e instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON format in request body" },
        { status: 400 }
      );
    }
    // Re-throw unexpected errors during parsing
    throw e;
  }

  if (!body || !body.repo || !body.path) {
    return NextResponse.json(
      { error: "repo and path are required" },
      { status: 400 }
    );
  }
  
  if (!REPO_REGEX.test(body.repo)) {
    return NextResponse.json({ error: "repo must be owner/repo (alphanumeric, ., _, - only)" }, { status: 400 });
  }
  
  const branch = body.branch || "main";
  const token = getUsableToken(body.token);

  // Construct URL safely: encode the entire path segment first.
  const encodedRepo = encodeURIComponent(body.repo);
  const encodedPath = encodeURIComponent(body.path);
  const encodedBranch = encodeURIComponent(branch);
  
  const url = `https://api.github.com/repos/${encodedRepo}/contents/${encodedPath}?ref=${encodedBranch}`;
  
  const res = await fetch(url, { headers: githubHeaders(token) });
  
  if (!res.ok) {
    return NextResponse.json(
      { error: `GitHub fetch failed (HTTP ${res.status})` },
      { status: res.status }
    );
  }

  const data = (await res.json()).catch(() => null) as GitHubContentsResponse | null;
  
  if (!data) {
    return NextResponse.json(
      { error: `GitHub returned a non-JSON payload (HTTP ${res.status})` },
      { status: 502 }
    );
  }
  
  const rawContent = data.content ?? "";
  const content =
    data.encoding === "base64"
      ? Buffer.from(rawContent.replace(/\n/g, ""), "base64").toString("utf-8")
      : rawContent;

  return NextResponse.json({
    content,
    sha: data.sha ?? "",
    path: data.path ?? body.path,
  });
}