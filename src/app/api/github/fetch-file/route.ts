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
  } catch (err) {
    if (err instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON format in request body" },
        { status: 400 }
      );
    }
    // Handle other request reading errors with context
    return NextResponse.json(
      { error: "Failed to parse request body due to an unexpected error during stream reading" },
      { status: 500 }
    );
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
  
  // Ensure branch is a non-empty string, defaulting to "main" if undefined or empty
  const branch = body.branch && body.branch.length > 0 ? body.branch : "main";
  const token = getUsableToken(body.token);

  // Construct URL safely. Path needs encoding, but ref parameter is generally safe or handled by API.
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
  
  if (!data || typeof data !== 'object') {
    return NextResponse.json(
      { error: `GitHub returned a non-object payload (HTTP ${res.status})` },
      { status: 502 }
    );
  }
  
  const githubData = data as GitHubContentsResponse;
  
  if (!githubData.content) {
    return NextResponse.json(
      { error: `GitHub response missing 'content' field (HTTP ${res.status})` },
      { status: 404 } // 404 is more appropriate if the file doesn't exist
    );
  }
  
  const rawContent = githubData.content;
  
  // Guard against empty content string which might pass truthiness checks if it were just null/undefined, 
  // but ensures we don't process an empty string unnecessarily if the API returned it.
  if (!rawContent) {
    return NextResponse.json(
      { error: `GitHub content field is empty (HTTP ${res.status})` },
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