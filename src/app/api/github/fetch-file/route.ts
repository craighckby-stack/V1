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

  // Construct URL safely. Path needs encoding.
  const url = `https://api.github.com/repos/${body.repo}/contents/${encodeURIComponent(body.path)}?ref=${branch}`;
  
  const res = await fetch(url, { headers: githubHeaders(token) });
  
  if (!res.ok) {
    // Provide more context in the error response
    const errorText = await res.text();
    return NextResponse.json(
      { error: `GitHub fetch failed (HTTP ${res.status}): ${errorText}` },
      { status: res.status }
    );
  }

  const data = await res.json();
  
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return NextResponse.json(
      { error: `GitHub returned an unexpected non-object payload (HTTP ${res.status})` },
      { status: 502 }
    );
  }
  
  const githubData = data as GitHubContentsResponse;
  
  if (!githubData.content) {
    // If content is missing, it usually means the file doesn't exist at this path/branch.
    return NextResponse.json(
      { error: `File not found or 'content' field is missing in GitHub response (HTTP ${res.status})` },
      { status: 404 }
    );
  }
  
  const rawContent = githubData.content;
  
  // Check for empty content string explicitly
  if (typeof rawContent !== 'string' || rawContent.length === 0) {
    return NextResponse.json(
      { error: `GitHub content field is empty or not a string (HTTP ${res.status})` },
      { status: 404 }
    );
  }

  const encoding = githubData.encoding || "text"; // Default to text if encoding is missing
  
  const content =
    encoding === "base64"
      ? Buffer.from(rawContent, "base64").toString("utf-8")
      : rawContent;

  return NextResponse.json({
    content,
    sha: githubData.sha ?? "",
    path: githubData.path ?? body.path,
  });
}