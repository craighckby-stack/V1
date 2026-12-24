import { NextResponse } from "next/server";
import { getUsableToken, githubHeaders } from "@/lib/pipeline/api/github-helpers";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const GITHUB_USER_API_URL = "https://api.github.com/user";

/**
 * Parses the x-oauth-scopes header into a clean array of scopes.
 * Handles null, undefined, empty strings, and malformed CSVs gracefully.
 */
function formatScopes(scopesHeader: string | undefined | null): string[] {
  if (!scopesHeader) {
    return [];
  }
  return scopesHeader
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Checks if the token's scopes cover all required scopes.
 * @param tokenScopes Scopes returned from GitHub API.
 * @param requiredScopes Scopes the caller requires.
 * @returns True if all required scopes are present in tokenScopes, false otherwise.
 */
function isTokenValidForScopes(tokenScopes: string[], requiredScopes: string[]): boolean {
  if (requiredScopes.length === 0) {
    return true;
  }
  const tokenScopeSet = new Set(tokenScopes);
  return requiredScopes.every((requiredScope) => tokenScopeSet.has(requiredScope));
}

/**
 * Returns an array of required scopes that are missing from the token's scopes.
 * @param tokenScopes Scopes returned from GitHub API.
 * @param requiredScopes Scopes the caller requires.
 * @returns Array of missing scopes.
 */
function getMissingScopes(tokenScopes: string[], requiredScopes: string[]): string[] {
  if (requiredScopes.length === 0) {
    return [];
  }
  const tokenScopeSet = new Set(tokenScopes);
  return requiredScopes.filter((requiredScope) => !tokenScopeSet.has(requiredScope));
}

async function validateTokenWithGithub(token: string): Promise<{ success: boolean; status?: number; data?: { username: string; avatarUrl: string | null; name: string | null; scopes: string[] }; error?: string }> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout
    
    const res = await fetch(GITHUB_USER_API_URL, {
      headers: githubHeaders(token),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!res.ok) {
      const errorBody = await res.text().catch(() => "Could not read error body.");
      // audit 2026-12-09: return the STATUS, not just a string containing it
      // — the caller used to branch on `error.includes('HTTP 4xx')`, which
      // never matched (the string says "HTTP 401", not "HTTP 4xx"), so every
      // GitHub-rejected token came back as a 500 instead of a 401.
      return { success: false, status: res.status, error: `GitHub rejected token (HTTP ${res.status}). Details: ${errorBody.substring(0, 100)}` };
    }

    const data = (await res.json().catch(() => null)) as { login: string; avatar_url?: string; name?: string | null } | null;
    if (!data || !data.login) {
      return { success: false, status: res.status, error: `GitHub returned an unparseable or incomplete user payload (HTTP ${res.status})` };
    }
    const scopesHeader = res.headers.get("x-oauth-scopes");
    const scopes = formatScopes(scopesHeader);

    return {
      success: true,
      data: {
        username: data.login,
        avatarUrl: data.avatar_url ?? null,
        name: data.name ?? null,
        scopes,
      },
    };
  } catch (err) {
    // Catch network errors or JSON parsing errors from fetch/res.json()
    return { success: false, error: `Network or parsing error during GitHub API call: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function POST(req: Request) {
  try {
    // audit 2026-12-10: malformed JSON body → the route's normal 400
    // envelope ({ valid:false, error }) instead of a raw SyntaxError 500.
    const body = (await req.json().catch(() => null)) as { token?: unknown; requiredScopes?: string[] } | null;
    if (!body || typeof body !== 'object' || !('token' in body)) {
      return NextResponse.json(
        { valid: false, error: "Request body must be a JSON object containing a 'token' field." },
        { status: 400 }
      );
    }
    const rawToken = (body as { token?: unknown; requiredScopes?: string[] }).token;
    
    if (typeof rawToken !== 'string') {
        return NextResponse.json(
            { valid: false, error: "Token field must be a string." },
            { status: 400 }
        );
    }

    const token = getUsableToken(rawToken);
    if (!token) {
      return NextResponse.json(
        { valid: false, error: "Invalid or missing GitHub token" },
        { status: 400 }
      );
    }

    const validationResult = await validateTokenWithGithub(token);

    if (!validationResult.success) {
      // audit 2026-12-09: branch on the real status — GitHub-rejected tokens
      // (401/403) are client-credential problems, not server faults.
      const status =
        validationResult.status === 401 || validationResult.status === 403
          ? 401
          : validationResult.status && validationResult.status >= 400 && validationResult.status < 500
            ? 400
            : 502;
      return NextResponse.json(
        { valid: false, error: validationResult.error || "Token validation failed." },
        { status }
      );
    }

    const { username, avatarUrl, name, scopes } = validationResult.data!;

    // Check scope requirements if provided in the request body
    if (body.requiredScopes) {
      // Validate requiredScopes is an array of strings
      if (!Array.isArray(body.requiredScopes) || !body.requiredScopes.every(scope => typeof scope === 'string')) {
        return NextResponse.json(
          { valid: false, error: "requiredScopes must be an array of strings" },
          { status: 400 }
        );
      }
      
      if (!isTokenValidForScopes(scopes, body.requiredScopes)) {
        const missingScopes = getMissingScopes(scopes, body.requiredScopes);
        return NextResponse.json(
          { 
            valid: false, 
            error: "Token does not possess all required scopes.",
            missingScopes
          },
          { status: 403 } // Forbidden due to insufficient permissions
        );
      }
    }

    return NextResponse.json({
      valid: true,
      username,
      avatarUrl,
      name,
      scopes,
    });
  } catch (err) {
    console.error("Fatal error in token validation endpoint:", err);
    return NextResponse.json(
      { valid: false, error: "Internal server error during token validation." },
      { status: 500 }
    );
  }
}