import { NextResponse } from "next/server";
import { getUsableToken, repoApiBase } from "@/lib/pipeline/api/github-helpers";
import { REPO_REGEX } from "@/lib/api/validate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface BatchFileEntry {
  path: string;
  content: string;
  sha?: string;
}

interface BatchCommitRequest {
  repo: string;
  branch: string;
  files: BatchFileEntry[];
  message: string;
  token?: string;
}

interface BatchResultEntry {
  path: string;
  success: boolean;
  sha?: string;
  error?: string;
}

interface GitHubCommitResponse {
  content?: { sha?: string; path?: string };
  message?: string;
}

const MAX_CONCURRENT_COMMITS = 10;

function validateFileEntry(file: BatchFileEntry): string | null {
  if (!file.path) {
    return "File entry is missing a path";
  }
  if (typeof file.content !== 'string') {
    return "File content must be a string";
  }
  return null;
}

function createErrorResponse(path: string, error: string): BatchResultEntry {
  return {
    path,
    success: false,
    error,
  };
}

function createSuccessResponse(path: string, sha?: string): BatchResultEntry {
  return {
    path,
    success: true,
    sha,
  };
}

async function commitFileToGitHub(
  repo: string,
  branch: string,
  token: string,
  file: BatchFileEntry,
  message: string
): Promise<BatchResultEntry> {
  const validationError = validateFileEntry(file);
  if (validationError) {
    return createErrorResponse(file.path, validationError);
  }

  try {
    const encodedFilePath = file.path.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/${repoApiBase(repo)}/contents/${encodedFilePath}`;
    const payload: Record<string, unknown> = {
      message: message,
      content: Buffer.from(file.content).toString("base64"),
      branch: branch,
    };
    if (file.sha) {
      payload.sha = file.sha;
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
    if (res.ok) {
      return createSuccessResponse(file.path, data.content?.sha);
    } else {
      return createErrorResponse(file.path, data.message ?? `HTTP ${res.status}: Failed to commit file`);
    }
  } catch (err) {
    return createErrorResponse(file.path, (err as Error).message);
  }
}

async function processBatchWithConcurrency(
  files: BatchFileEntry[],
  processor: (file: BatchFileEntry) => Promise<BatchResultEntry>,
  concurrency: number = MAX_CONCURRENT_COMMITS
): Promise<BatchResultEntry[]> {
  const results: BatchResultEntry[] = [];
  const chunks: BatchFileEntry[][] = [];

  // Split files into chunks for concurrent processing
  for (let i = 0; i < files.length; i += concurrency) {
    chunks.push(files.slice(i, i + concurrency));
  }

  // Process each chunk sequentially
  for (const chunk of chunks) {
    // Process all files in the chunk concurrently
    const chunkResults = await Promise.allSettled(
      chunk.map(file => processor(file))
    );

    // Add results to final array
    chunkResults.forEach(result => {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        results.push({
          path: 'unknown',
          success: false,
          error: 'Internal promise rejection during commit execution',
        });
      }
    });
  }

  return results;
}

export async function POST(req: Request) {
  try {
    const body = await req.json() as BatchCommitRequest;

    if (!body || !body.repo || !body.branch || !Array.isArray(body.files) || body.files.length === 0 || !body.message) {
      return NextResponse.json(
        { error: "repo, branch, a non-empty files array, and message are required" },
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

    // Process files with controlled concurrency
    const finalResults = await processBatchWithConcurrency(
      body.files,
      (file) => commitFileToGitHub(body.repo, body.branch, token, file, body.message),
      MAX_CONCURRENT_COMMITS
    );

    const committedCount = finalResults.filter(r => r.success).length;

    return NextResponse.json({
      success: committedCount === body.files.length,
      committedCount,
      totalCount: body.files.length,
      results: finalResults,
    });
  } catch (err) {
    console.error("[api/github/batch-commit]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}