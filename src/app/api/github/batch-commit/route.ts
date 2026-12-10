import { NextResponse } from "next/server";
import { getUsableToken } from "@/lib/pipeline/api/github-helpers";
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

async function commitFile(
  repo: string,
  branch: string,
  token: string,
  file: BatchFileEntry,
  message: string
): Promise<BatchResultEntry> {
  if (!file.path) {
    return {
      path: "unknown",
      success: false,
      error: "File entry is missing a path",
    };
  }
  if (typeof file.content !== 'string') {
    return {
      path: file.path,
      success: false,
      error: "File content must be a string",
    };
  }

  try {
    const encodedFilePath = file.path.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.github.com/repos/${encodeURIComponent(repo)}/contents/${encodedFilePath}`;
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
      return {
        path: file.path,
        success: true,
        sha: data.content?.sha,
      };
    } else {
      // Use specific error message from GitHub response if available, otherwise use status
      return {
        path: file.path,
        success: false,
        error: data.message ?? `HTTP ${res.status}: Failed to commit file`,
      };
    }
  } catch (err) {
    return {
      path: file.path,
      success: false,
      error: (err as Error).message,
    };
  }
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

    // Execute all file commits in parallel to reduce latency
    const commitPromises = body.files.map(file =>
      commitFile(body.repo, body.branch, token, file, body.message)
    );

    const results = await Promise.allSettled(commitPromises);

    const finalResults: BatchResultEntry[] = results.map(result => {
      if (result.status === 'fulfilled') {
        // commitFile is guaranteed to return BatchResultEntry
        return result.value;
      }
      // This branch handles unexpected promise rejections from commitFile itself
      return {
        path: 'unknown',
        success: false,
        error: 'Internal promise rejection during commit execution',
      };
    });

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