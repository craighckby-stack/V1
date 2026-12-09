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

export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as BatchCommitRequest | null;
    // Audit 2, item 16: an EMPTY files array passed validation and then
    // reported success ("committed 0 of 0") — a no-op dressed as a success.
    if (!body || !body.repo || !body.branch || !Array.isArray(body.files) || body.files.length === 0 || !body.message) {
      return NextResponse.json(
        { error: "repo, branch, a non-empty files array, and message are required" },
        { status: 400 }
      );
    }
    // audit 2026-12-09: repo format validation (validate.ts documents these
    // routes as REPO_REGEX users — they never validated). Path segments are
    // encoded per-file below.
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

    const results: BatchResultEntry[] = [];
    let committedCount = 0;

    for (const file of body.files) {
      if (!file.path) {
        results.push({
          path: "unknown",
          success: false,
          error: "File entry is missing a path",
        });
        continue;
      }
      if (typeof file.content !== 'string') {
        results.push({
          path: file.path,
          success: false,
          error: "File content must be a string",
        });
        continue;
      }
      
      try {
        const encodedFilePath = file.path.split("/").map(encodeURIComponent).join("/");
        const url = `https://api.github.com/repos/${encodeURIComponent(body.repo)}/contents/${encodedFilePath}`;
        const payload: Record<string, unknown> = {
          message: body.message,
          content: Buffer.from(file.content).toString("base64"),
          branch: body.branch,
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
          committedCount++;
          results.push({
            path: file.path,
            success: true,
            sha: data.content?.sha,
          });
        } else {
          results.push({
            path: file.path,
            success: false,
            error: data.message ?? `HTTP ${res.status}`,
          });
        }
      } catch (err) {
        results.push({
          path: file.path,
          success: false,
          error: (err as Error).message,
        });
      }
    }

    return NextResponse.json({
      success: committedCount === body.files.length,
      committedCount,
      totalCount: body.files.length,
      results,
    });
  } catch (err) {
    // audit 2026-12-10: full detail server-side, fixed message to the client.
    console.error("[api/github/batch-commit]", err);
    return NextResponse.json(
      { error: "internal error — see server log" },
      { status: 500 }
    );
  }
}