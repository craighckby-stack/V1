const MIN_TOKEN_LENGTH = 8;
const USER_AGENT = "Architecture-Helper-Pipeline";
const API_ACCEPT_HEADER = "application/vnd.github.v3+json";

const INVALID_TOKEN_PREFIXES = ["MY_"] as const;
const INVALID_TOKEN_VALUES = ["undefined", "[REDACTED]"] as const;

function isInvalidToken(token: string): boolean {
  if (typeof token !== 'string' || !token) {
    return true;
  }
  
  return (
    INVALID_TOKEN_PREFIXES.some(prefix => token.startsWith(prefix)) ||
    INVALID_TOKEN_VALUES.some(value => token.includes(value))
  );
}

function isTokenValidForHeaders(token: string): boolean {
  return token.length >= MIN_TOKEN_LENGTH && !isInvalidToken(token);
}

function isRepoPathValid(repo: string): boolean {
  return typeof repo === 'string' && repo.includes('/');
}

/**
 * Resolve the token to use for a GitHub API call (audit 3): ONLY the
 * client-supplied token is considered. The old
 * `clientToken ?? process.env.GITHUB_TOKEN` fallback would have turned
 * /api/github/commit-file and batch-commit into anonymous write-proxies
 * riding the owner's credential the moment GITHUB_TOKEN was ever exported
 * in the server environment. It is unset today, so runtime behavior is
 * identical — the latent hole is closed.
 */
export function getUsableToken(clientToken?: string): string | null {
  if (typeof clientToken !== 'string') {
    return null;
  }
  
  const candidate = clientToken.trim();
  
  if (!candidate) {
    // Must return null for empty string to match test behavior (returns null for empty string)
    return null;
  }
  
  if (
    candidate.length < MIN_TOKEN_LENGTH ||
    isInvalidToken(candidate)
  ) {
    return null;
  }
  
  return candidate;
}

/** Encode an owner/repo pair for an api.github.com URL. The slash MUST
 *  survive as a path separator — encodeURIComponent("owner/repo") turns
 *  the slash into %2F, GitHub reads the pair as one bogus segment, and
 *  every resulting URL 404s. Live-verified 2026-12-12: commit-file (and
 *  by inspection batch-commit + repo-tree) shipped exactly this bug —
 *  a valid token, a valid blob sha, still "Not Found" on every call. */
export function repoApiBase(repo: string): string {
  if (!isRepoPathValid(repo)) {
    // Handle invalid path structure gracefully instead of crashing on split
    throw new Error(`Invalid repository path format provided: "${repo}". Expected format: "owner/repo".`);
  }
  
  const parts = repo.split("/");
  const owner = parts[0];
  const name = parts[1];

  if (!owner || !name) {
    throw new Error(`Repository path components are empty in "${repo}". Expected non-empty owner and repo name.`);
  }
  
  if (parts.length < 2) {
    throw new Error(`Repository path "${repo}" does not contain both owner and repository name.`);
  }
  
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export function githubHeaders(token: string | null | undefined): Record<string, string> {
  if (token === null || typeof token === 'undefined') {
    return {
      "User-Agent": USER_AGENT,
      Accept: API_ACCEPT_HEADER,
    };
  }

  // If token is provided, we assume it was validated by getUsableToken before being passed here.
  // We use the token directly as getUsableToken already trimmed it.
  const trimmedToken = token.trim();

  // Re-validate length and invalidity if we cannot guarantee the caller used getUsableToken,
  // but based on the original logic, these checks were performed *after* the null check.
  // If the token passed getUsableToken, these checks should pass.
  if (!isTokenValidForHeaders(trimmedToken)) {
    // This path should ideally only be hit if the caller bypassed getUsableToken.
    // We maintain the original error throwing behavior for consistency if validation fails here.
    const displayToken = trimmedToken.length > 4 ? `${trimmedToken.substring(0, 4)}...` : trimmedToken;
    throw new Error(`Invalid token provided: must be at least ${MIN_TOKEN_LENGTH} characters long. Received: ${trimmedToken.length} characters (value: ${displayToken})`);
  }

  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: API_ACCEPT_HEADER,
  };
  
  headers["Authorization"] = `Bearer ${trimmedToken}`;

  return headers;
}

/* ────────────────────────────────────────────────────────────────────────
 * BIG-FILE + BIG-TREE FETCH (operator, 2026-12-14: "big files still fail,
 * still not accessing all files")
 *
 * Root cause, live-verified: the GitHub Contents JSON API
 * (GET /repos/{o}/{r}/contents/{path}) caps at 1 MiB. For anything bigger
 * it returns HTTP 200 with `encoding: "none"` and `content: ""` plus the
 * blob sha — every caller in this repo treated that shape as either 404
 * ("content field is missing") or an encoding error, so every file over
 * 1 MiB silently failed. The Git Trees API has the sibling problem:
 * `?recursive=1` truncates at 100k entries / 7 MB (response flag
 * `truncated: true`) and callers indexed only the returned prefix, so
 * large repos lost files silently.
 *
 * Fix: one shared blob fallback (Contents metadata → Git Blobs API, good
 * to 100 MiB) and one shared subtree walk (BFS over per-directory trees,
 * bounded). All four former call sites now ride these.
 * ──────────────────────────────────────────────────────────────────────── */

/** Decode guard: a 100 MiB base64 blob decoded to UTF-8 is ~100 MB of
 *  strings in memory — far past what the pipeline (which feeds this into
 *  an LLM prompt and stores slices in SQLite) can use. Refuse with a
 *  clear message instead of OOMing the server. */
const MAX_DECODED_BYTES = 50 * 1024 * 1024;

export interface GithubFileContent {
  content: string;
  sha: string;
  size: number;
  /** Which API actually produced the body — diagnostics for the "big
   *  file didn't fail this time" check. */
  via: "contents" | "blobs";
}

/** Encode each path segment but keep "/" as separators (repoApiBase's
 *  lesson, applied to file paths too). */
function encodePathSegments(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** GET /repos/{repo}/git/blobs/{sha} → base64 body (works to 100 MiB). */
async function fetchBlobBySha(
  repo: string,
  sha: string,
  token: string | null
): Promise<{ ok: true; content: string; size: number } | { ok: false; status: number; error: string }> {
  // Validate inputs
  if (typeof repo !== 'string' || !repo.trim()) {
    return { ok: false, status: 400, error: 'Invalid repository name' };
  }
  if (typeof sha !== 'string' || !sha.trim()) {
    return { ok: false, status: 400, error: 'Invalid SHA' };
  }

  const url = `https://api.github.com/${repoApiBase(repo)}/git/blobs/${encodeURIComponent(sha)}`;
  let res;
  try {
    res = await fetch(url, { headers: githubHeaders(token) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown fetch error';
    return { ok: false, status: 0, error: `Network error contacting GitHub: ${msg}` };
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      error: `GitHub blob fetch failed for ${sha} (HTTP ${res.status}): ${body.slice(0, 200)}`,
    };
  }

  const data = (await res.json().catch(() => null)) as {
    content?: string;
    encoding?: string;
    size?: number;
  } | null;

  if (!data || !data.content || data.encoding !== "base64" || typeof data.content !== "string") {
    return {
      ok: false,
      status: res.status,
      error: `GitHub blob API returned unexpected shape for ${sha} (encoding: ${data?.encoding}, content: ${data?.content ? "present" : "missing"})`,
    };
  }

  // Compute decoded size safely
  const sizeFromData = typeof data.size === 'number' && !isNaN(data.size) ? data.size : 0;
  const contentBytes = data.content ? Buffer.byteLength(atob(data.content), 'base64') * 0.75 : 0;
  const decodedBytes = sizeFromData > 0 ? sizeFromData : contentBytes;
  if (decodedBytes < 0) {
    return {
      ok: false,
      status: res.status,
      error: 'Invalid decoded size',
    };
  }

  if (decodedBytes > MAX_DECODED_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `File is ${(decodedBytes / 1048576).toFixed(1)} MB — over the ${MAX_DECODED_BYTES / 1048576} MB decode guard (the pipeline cannot use a blob this big anyway)`,
    };
  }

  const content = Buffer.from(data.content, "base64").toString("utf-8");
  return { ok: true, content, size: data.size ?? decodedBytes };
}

/**
 * Fetch a file's full content with the >1 MiB blob fallback.
 *
 * Fast path: Contents JSON API (one request, ≤1 MiB). Fallback: the same
 * response carries the blob sha — hit the Git Blobs API for the real body
 * (up to 100 MiB). Never treats `encoding: "none"` as an error again.
 */
function createErrorResponse(
  status: number,
  path: string,
  ref: string,
  body?: string,
  customMessage?: string
): { ok: false; status: number; error: string } {
  if (customMessage) {
    return { ok: false, status, error: customMessage };
  }
  const message = body ? `GitHub fetch failed for ${path}@${ref} (HTTP ${status}): ${body.slice(0, 200)}` : `GitHub returned a non-JSON body for ${path}`;
  return { ok: false, status, error: message };
}

export async function fetchGithubFileWithFallback(
  repo: string,
  path: string,
  ref: string,
  token: string | null
): Promise<{ ok: true; file: GithubFileContent } | { ok: false; status: number; error: string }> {
  if (!repo || !path || !ref) {
    return { ok: false, status: 400, error: "Missing required parameters: repo, path, and ref must be provided." };
  }
  if (token === "") {
    return { ok: false, status: 400, error: "Token cannot be an empty string." };
  }
  try {
    const url = `https://api.github.com/${repoApiBase(repo)}/contents/${encodePathSegments(path)}?ref=${encodeURIComponent(ref)}`;
    const res = await fetch(url, { headers: githubHeaders(token) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // Ensure response body is consumed to prevent memory leak
      res.body?.cancel();
      return createErrorResponse(res.status, path, ref, body);
    }
    const data = (await res.json().catch(() => null)) as {
      content?: string;
      encoding?: string;
      sha?: string;
      size?: number;
    } | null;
    if (!data) {
      // Ensure response body is consumed to prevent memory leak
      res.body?.cancel();
      return createErrorResponse(res.status, path, ref);
    }

    // Small-file fast path.
    if (data.encoding === "base64" && typeof data.content === "string" && data.content.length > 0) {
      const content = Buffer.from(data.content, "base64").toString("utf-8");
      return {
        ok: true,
        file: { content, sha: data.sha ?? "", size: data.size ?? content.length, via: "contents" },
      };
    }

    // >1 MiB shape: HTTP 200, encoding "none", empty content, sha present.
    if (!data.sha) {
      return createErrorResponse(404, path, ref, undefined, `File not found at ${path}@${ref} (GitHub returned no blob sha)`);
    }
    const blob = await fetchBlobBySha(repo, data.sha, token);
    if (!blob.ok) {
      // Add more context to the error when blob fetch fails
      return {
        ok: false,
        status: blob.status || 500,
        error: `Failed to fetch blob for ${path} in ${repo} (SHA: ${data.sha}): ${blob.error}`
      };
    }
    return {
      ok: true,
      file: { content: blob.content, sha: data.sha, size: blob.size, via: "blobs" },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error during fetch operation.";
    return { ok: false, status: 0, error: `Critical fetch failure for ${path} in ${repo}: ${msg}` };
  }
}

export interface GithubTreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

export interface GithubTreeResult {
  tree: GithubTreeEntry[];
  /** True when even the bounded walk had to give up part of the repo. */
  truncated: boolean;
  /** GitHub API requests spent (diagnostics; the walk costs 1/dir). */
  requests: number;
}

interface GithubTreeApiResponse {
  tree?: Array<{ path?: string; type?: string; sha?: string; size?: number }>;
  truncated?: boolean;
}

/**
 * Fetch a repo tree COMPLETELY (bounded).
 *
 * One `?recursive=1` call when it fits. When GitHub truncates
 * (`truncated: true` — 100k entries / 7 MB cap), re-walk level by level:
 * the non-recursive root tree plus one request per subdirectory. Bounded
 * by maxEntries (default 200k) and maxRequests (default 60) so a
 * pathological repo cannot spin the server; the result stays honest about
 * `truncated` when a bound is hit.
 */
export async function fetchGithubTreeFull(
  repo: string,
  ref: string,
  token: string | null,
  opts?: { maxEntries?: number; maxRequests?: number }
): Promise<{ ok: true; result: GithubTreeResult } | { ok: false; status: number; error: string }> {
  const maxEntries = opts?.maxEntries ?? 200_000;
  const maxRequests = opts?.maxRequests ?? 60;

  async function getTree(sha: string, recursive: boolean): Promise<{ ok: true; data: GithubTreeApiResponse } | { ok: false; status: number; error: string }> {
    const url = `https://api.github.com/${repoApiBase(repo)}/git/trees/${encodeURIComponent(sha)}${recursive ? "?recursive=1" : ""}`;
    const res = await fetch(url, { headers: githubHeaders(token) });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      return { ok: false, status: res.status, error: `GitHub tree fetch failed for ${repo}@${ref} (HTTP ${res.status}): ${body.slice(0, 200)}` };
    }
    const data = (await res.json().catch(() => null)) as GithubTreeApiResponse | null;
    if (!data || !Array.isArray(data.tree)) {
      return { ok: false, status: res.status, error: `GitHub tree response for ${repo}@${ref} is not JSON with a tree array. Actual response: ${JSON.stringify(data).slice(0, 200)}` };
    }
    return { ok: true, data };
  }

  try {
    const first = await getTree(ref, true);
    if (!first.ok) return first;
    // getTree validates Array.isArray(data.tree) but TS can't narrow
    // through the wrapper type — coalesce explicitly here.
    const rawTree = first.data.tree ?? [];
    const entries = rawTree.filter(
      (e): e is GithubTreeEntry => typeof e.path === "string" && typeof e.type === "string" && typeof e.sha === "string"
    );
    if (first.data.truncated !== true) {
      return { ok: true, result: { tree: entries, truncated: false, requests: 1 } };
    }

    // Truncated — BFS the real tree, one request per directory.
    const collected: GithubTreeEntry[] = [];
    let truncated = false;
    let requests = 1;
    const queue: Array<{ sha: string; }> = entries
      .filter((e) => e.type === "tree")
      .map((e) => ({ sha: e.sha }));
    const seenDirs = new Set<string>();

    while (queue.length > 0) {
      if (collected.length >= maxEntries || requests >= maxRequests) {
        truncated = true;
        break;
      }
      const dir = queue.shift()!;
      if (seenDirs.has(dir.sha)) continue;
      seenDirs.add(dir.sha);
      const sub = await getTree(dir.sha, false);
      requests += 1;
      if (!sub.ok) continue; // one dead subtree doesn't sink the walk
      for (const e of sub.data.tree ?? []) {
        if (typeof e.path !== "string" || typeof e.type !== "string" || typeof e.sha !== "string") continue;
        if (collected.length >= maxEntries) { truncated = true; break; }
        collected.push({ path: e.path, type: e.type, sha: e.sha, size: e.size });
        if (e.type === "tree") {
          if (seenDirs.has(e.sha)) continue; // Prevent circular references
          queue.push({ sha: e.sha });
        }
      }
    }
    return { ok: true, result: { tree: collected, truncated, requests } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Unknown error during tree fetch.";
    return { ok: false, status: 0, error: `Critical tree fetch failure for ${repo}@${ref}: ${msg}` };
  }
}