/**
 * Target GitHub — lib-level GitHub API helpers for EXTERNAL target repos.
 *
 * Server-only. The existing /api/github/* routes inline their API calls
 * (they were built for the manual runner UI); target mode needs the same
 * primitives callable from the pipeline lib, so this module owns them:
 *   - repo info + recursive tree listing
 *   - file fetch (Contents API, base64 → utf-8)
 *   - branch creation from a base ref (same refs pattern as loop-runtime)
 *   - single-file commit via the Contents PUT (same shape as the
 *     commit-file route, including the "fetch blob sha at the branch
 *     first" TOCTOU-safe sequence)
 *   - branch listing + loop-t-NN numbering
 *   - a pure unified-diff builder for the secret-scan gate
 *
 * Token handling: the token is only ever sent as an Authorization header
 * — never in a URL, a log line, or an error message. Error bodies from
 * GitHub are truncated and never echoed back with headers.
 */

import { validTargetRepoFormat } from "./target-store";

const GH_API = "https://api.github.com";
const USER_AGENT = "LOOP-target-mode";
const MAX_ERROR_MESSAGE_LENGTH = 200;
const EXPONENTIAL_BACKOFF_BASE_MS = 1000;
const MAX_BRANCH_NAME_LENGTH = 255;

function ghHeaders(token: string | null, accept = "application/vnd.github.v3+json"): Record<string, string> {
  const h: Record<string, string> = {
    Accept: accept,
    "User-Agent": USER_AGENT,
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** Truncate + sanitize a GitHub error body into a safe message. */
function ghError(status: number, body: unknown, fallback: string): string {
  let msg: string | undefined;
  if (typeof body === "object" && body !== null && "message" in body && typeof (body as { message: unknown }).message === "string") {
    msg = (body as { message: string }).message;
  }

  const safeMsg = msg !== undefined ? msg : fallback;
  return `GitHub API ${status}: ${String(safeMsg).slice(0, MAX_ERROR_MESSAGE_LENGTH)}`;
}

export interface TargetTreeFile {
  path: string;
  size: number;
  sha: string;
}

export interface TargetTreeInfo {
  files: TargetTreeFile[];
  defaultBranch: string;
  truncated: boolean;
}

/** GET /repos/{repo} → default branch (null on 404/network failure). */
export async function getRepoDefaultBranch(
  repo: string,
  token: string | null
): Promise<string | null> {
  try {
    // audit 2026-12-09: repo arrives from an ad-hoc path (autofork seeds,
    // operator-supplied `autofork scan <repo>`) — validate the shape and
    // encode the segments instead of interpolating raw into the GitHub URL.
    if (!validTargetRepoFormat(repo)) return null;
    const [owner, name] = repo.split("/");
    const res = await fetch(`${GH_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { headers: ghHeaders(token) });
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { default_branch?: string } | null;
    return data?.default_branch ?? null;
  } catch {
    return null;
  }
}

/** Cap on tree entries we consider (huge monorepos → honest truncation). */
const MAX_TREE_FILES = 400;

/** Directories to skip entirely when `skipMetaDirs` is true — these are
 *  meta/docs/config directories that can have thousands of files (e.g.
 *  deepseek-ai/deepseek-harness has 2000+ .agents/notes/ markdown files)
 *  and would fill the tree cap before any actual source file appears. */
const META_DIRS_TO_SKIP = new Set([
  ".agents", ".github", ".vscode", ".idea", ".husky", ".git",
  "docs", "doc", "documentation", "wiki",
  "node_modules", "dist", "build", "target", "vendor",
]);

/** GET /git/trees/{ref}?recursive=1 → candidate blob list.
 *  `maxTreeFiles` (optional) overrides the 400-file cap — auto-fork
 *  uses 2000 (it has the sealed PAT + needs to see past large docs/
 *  meta directories to find actual source files in big repos).
 *  `skipMetaDirs` (optional) skips meta/docs directories (.agents/,
 *  .github/, docs/, etc.) BEFORE counting toward the cap — so the cap
 *  is spent on actual source files, not 2000 markdown docs. Auto-fork
 *  passes true (it wants source); the gauntlet passes false (it wants
 *  the full tree for its own picker). */
export async function listTargetTree(
  repo: string,
  ref: string,
  token: string | null,
  maxTreeFiles?: number,
  skipMetaDirs?: boolean,
): Promise<{ ok: true; tree: TargetTreeInfo } | { ok: false; error: string }> {
  // Input validation
  if (!repo || typeof repo !== 'string') {
    return { ok: false, error: 'Invalid repository parameter: repo must be a non-empty string' };
  }
  if (!ref || typeof ref !== 'string') {
    return { ok: false, error: 'Invalid ref parameter: ref must be a non-empty string' };
  }
  // Optional param: undefined = false (the documented gauntlet default).
  // Only reject actual junk (string/number/object). Rejecting undefined
  // contradicted the `skipMetaDirs?: boolean` signature and broke every
  // caller that omits the arg (target-runner.ts:213, api/pipeline/auto/
  // pick/route.ts:144) with "skipMetaDirs must be a boolean" — audit
  // 2026-12-12 (operator-reported AUTO RUN FAILED).
  if (skipMetaDirs !== undefined && typeof skipMetaDirs !== 'boolean') {
    return { ok: false, error: 'skipMetaDirs must be a boolean or omitted' };
  }

  // Use provided maxTreeFiles if positive, otherwise use default. Handle undefined gracefully.
  const cap = (typeof maxTreeFiles === 'number' && maxTreeFiles >= 0) ? maxTreeFiles : MAX_TREE_FILES;
  if (cap <= 0) {
    return { ok: false, error: 'maxTreeFiles must be a positive number or omitted' };
  }

  let retryCount = 0;
  const maxRetries = 3;

  while (retryCount <= maxRetries) {
    try {
      const res = await fetch(
        // audit 2026-12-09: encode owner/name segments (ref already was).
        `${GH_API}/repos/${encodeURIComponent(repo.split("/")[0])}/${encodeURIComponent(repo.split("/")[1])}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
        { headers: ghHeaders(token) }
      );

      if (!res.ok) {
        const body = await res.json().catch(() => null);
        
        // Handle rate limiting specifically
        if (res.status === 403 && body?.message?.includes('rate limit')) {
          if (retryCount === maxRetries) {
            return { ok: false, error: 'GitHub API rate limit exceeded. Check usage limits.' };
          }
          retryCount++;
          // Exponential backoff
          await new Promise(resolve => setTimeout(resolve, EXPONENTIAL_BACKOFF_BASE_MS * Math.pow(2, retryCount)));
          continue;
        }
        
        const errorContext = body?.message ? ` Message: ${body.message}` : '';
        return { ok: false, error: ghError(res.status, body, `could not list tree for ${repo}@${ref}${errorContext}`) };
      }

      const data = (await res.json()) as {
        tree?: Array<{ path?: string; type?: string; size?: number; sha?: string }>;
        truncated?: boolean;
      };

      const files: TargetTreeFile[] = [];
      const treeEntries = data.tree ?? [];
      
      const metaDirs = META_DIRS_TO_SKIP instanceof Set ? META_DIRS_TO_SKIP : new Set(META_DIRS_TO_SKIP as string[]);

      for (const entry of treeEntries) {
        if (entry.type !== "blob" || !entry.path || !entry.sha) continue;
        
        if (skipMetaDirs) {
          const segments = entry.path.split("/");
          if (segments.some((s) => metaDirs.has(s))) continue;
        }
        
        files.push({ path: entry.path, size: entry.size ?? 0, sha: entry.sha });
        if (files.length >= cap) break;
      }

      return {
        ok: true,
        tree: {
          files,
          defaultBranch: "",
          truncated: Boolean(data.truncated) || (treeEntries.length ?? 0) >= cap,
        },
      };
    } catch (err) {
      if (retryCount < maxRetries) {
        retryCount++;
        // Exponential backoff for network errors
        await new Promise(resolve => setTimeout(resolve, EXPONENTIAL_BACKOFF_BASE_MS * Math.pow(2, retryCount)));
        continue;
      }
      
      const error = err as Error;
      let errorMessage = `Tree listing failed for ${repo}@${ref}`;
      if (error.message.includes('fetch')) {
        errorMessage += ': Network error - unable to reach GitHub API. Check connectivity or token validity.';
      } else if (error.message.includes('JSON')) {
        errorMessage += ': Invalid response format from GitHub API.';
      } else {
        errorMessage += `: ${error.message}`;
      }
      
      return { ok: false, error: errorMessage };
    }
  }
  
  return { ok: false, error: `Tree listing failed for ${repo}@${ref} after maximum retries (${maxRetries + 1})` };
}

export interface FetchedTargetFile {
  content: string;
  /** Blob sha at the fetched ref — needed for the Contents PUT. */
  blobSha: string;
  size: number;
}

/** GET /contents/{path}?ref={ref} → {content, blobSha}. Returns ok:false
 *  (not null) so "missing" and "broken" are distinguishable to the caller. */
export async function fetchTargetFile(
  repo: string,
  path: string,
  ref: string,
  token: string | null
): Promise<{ ok: true; file: FetchedTargetFile } | { ok: false; status: number; error: string }> {
  if (!repo || !path || !ref) {
    return { ok: false, status: 400, error: "Missing required parameters: repo, path, and ref must be provided." };
  }
  try {
    const url = `${GH_API}/repos/${repo}/contents/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}?ref=${encodeURIComponent(ref)}`;
    const res = await fetch(url, { headers: ghHeaders(token) });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      return {
        ok: false,
        status: res.status,
        error: ghError(res.status, body, `Failed to fetch file ${path} from repo ${repo} at ref ${ref}`),
      };
    }
    const data = (await res.json()) as {
      content?: string;
      encoding?: string;
      sha?: string;
      size?: number;
    };
    if (data.encoding !== "base64" || typeof data.content !== "string") {
      return { ok: false, status: res.status, error: `Unexpected Contents API encoding or missing content for file ${path}` };
    }
    const content = Buffer.from(data.content, "base64").toString("utf-8");
    return {
      ok: true,
      file: { content, blobSha: data.sha ?? "", size: data.size ?? content.length },
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Unknown error during fetch operation.";
    return { ok: false, status: 0, error: `Critical fetch failure for ${path} in ${repo}: ${errorMessage}` };
  }
}

/**
 * Ensure branch exists (create from baseRef's HEAD if missing). Same
 * fail-open philosophy as the commit-file route's ensureBranch: an
 * unexpected status here returns ok:false with the reason, and the
 * caller decides to abort — the commit PUT is never attempted blind.
 */
export async function ensureTargetBranch(
  repo: string,
  branch: string,
  baseRef: string,
  token: string | null
): Promise<{ ok: boolean; error?: string }> {
  if (!repo || typeof repo !== 'string') {
    return { ok: false, error: "Invalid input: repository name must be a non-empty string." };
  }
  if (!branch || typeof branch !== 'string') {
    return { ok: false, error: "Invalid input: branch name must be a non-empty string." };
  }
  if (!baseRef || typeof baseRef !== 'string') {
    return { ok: false, error: "Invalid input: base reference must be a non-empty string." };
  }
  
  // Basic branch name validation
  if (branch.includes('..') || branch.includes('@{') || branch.length > MAX_BRANCH_NAME_LENGTH) {
    return { ok: false, error: "Invalid branch name: contains invalid characters or is too long" };
  }
  
  try {
    const headers = ghHeaders(token, "application/vnd.github.v3+json");
    
    // Check if branch exists and check base reference existence in parallel
    const [refRes, baseRes] = await Promise.all([
      fetch(
        `${GH_API}/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
        { headers }
      ),
      fetch(
        `${GH_API}/repos/${repo}/git/ref/heads/${encodeURIComponent(baseRef)}`,
        { headers }
      ),
    ]);

    if (refRes.ok) return { ok: true };
    if (refRes.status !== 404) {
      const body = await refRes.json().catch(() => null);
      return { ok: false, error: ghError(refRes.status, body, `branch check failed for ${branch}`) };
    }

    if (!baseRes.ok) {
      const body = await baseRes.json().catch(() => null);
      return { ok: false, error: ghError(baseRes.status, body, `base branch ${baseRef} not resolvable for ${repo}`) };
    }
    
    // Only parse JSON if response was OK
    let baseData: { object?: { sha?: string } };
    try {
        baseData = (await baseRes.json()) as { object?: { sha?: string } };
    } catch (e) {
        return { ok: false, error: `Failed to parse base branch ${baseRef} response from ${repo}: ${(e as Error).message}` };
    }
    
    const baseSha = baseData.object?.sha;
    if (!baseSha) return { ok: false, error: `base branch ${baseRef} has no HEAD sha in ${repo}` };
    
    // Attempt to create branch
    const createRes = await fetch(`${GH_API}/repos/${repo}/git/refs`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
    });
    
    if (createRes.ok) return { ok: true };
    
    // Handle race condition: if branch already exists, that's actually success
    if (createRes.status === 422 && createRes.headers.get('X-GitHub-Request-Id')?.includes('already_exists')) {
      return { ok: true };
    }
    
    const body = await createRes.json().catch(() => null);
    return { ok: false, error: ghError(createRes.status, body, `could not create branch ${branch} in ${repo}`) };
  } catch (err) {
    return { ok: false, error: `Branch ensure failed for repo ${repo} and branch ${branch}: ${(err as Error).message}` };
  }
}

export interface CommitOutcome {
  ok: boolean;
  commitSha?: string;
  error?: string;
}

/**
 * Commit one file to a branch via the Contents PUT. Fetches the blob sha
 * AT THE TARGET BRANCH first (the branch was just created from baseRef,
 * but re-resolving at the branch is the TOCTOU-safe sequence the
 * commit-file route uses).
 */
export async function commitTargetFile(opts: {
  repo: string;
  path: string;
  branch: string;
  content: string;
  message: string;
  token: string | null;
}): Promise<CommitOutcome> {
  const { repo, path, branch, content, message, token } = opts;
  try {
    const headers = ghHeaders(token, "application/vnd.github.v3+json");
    const url = `${GH_API}/repos/${repo}/contents/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`;

    // Blob sha at the target branch (404 → file does not exist there → null sha = create).
    let sha: string | null = null;
    const existingRes = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers });
    
    if (existingRes.ok) {
      const data = await existingRes.json();
      sha = (data as { sha?: string }).sha ?? null;
    } else if (existingRes.status === 404) {
      // File does not exist, sha remains null (create operation)
    } else {
      // Handle other HTTP errors (4xx/5xx)
      const body = await existingRes.json().catch(() => null);
      return { ok: false, error: ghError(existingRes.status, body, `Failed to resolve existing file at ${path} on branch ${branch}`) };
    }

    const putRes = await fetch(url, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        content: Buffer.from(content, "utf-8").toString("base64"),
        branch,
        ...(sha ? { sha } : {}),
      }),
    });
    
    if (!putRes.ok) {
      const body = await putRes.json().catch(() => null);
      return { ok: false, error: ghError(putRes.status, body, `Contents PUT failed for ${path} on branch ${branch}`) };
    }
    
    const data = await putRes.json();
    return { ok: true, commitSha: (data as { commit?: { sha?: string } }).commit?.sha };
  } catch (err) {
    // Catch network errors, JSON parsing errors, etc.
    const errorMessage = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Commit failed due to runtime error: ${errorMessage}` };
  }
}

/** GET /branches (up to 3 pages × 100) → branch names. */
export async function listTargetBranches(
  repo: string,
  token: string | null
): Promise<string[]> {
  const names: string[] = [];
  let page = 1;
  let hasMore = true;

  while (hasMore) {
    try {
      const res = await fetch(
        `${GH_API}/repos/${repo}/branches?per_page=100&page=${page}`,
        { headers: ghHeaders(token) }
      );
      if (!res.ok) {
        // Use ghError for structured error reporting if possible, otherwise log context
        console.error(`Failed to fetch branches for ${repo} on page ${page}: Status ${res.status}`);
        break;
      }
      const data = (await res.json()) as Array<{ name?: string }>;

      if (data.length === 0) {
        hasMore = false;
        break;
      }

      for (const b of data) {
        if (b.name) names.push(b.name);
      }

      if (data.length < 100) {
        hasMore = false;
      } else {
        page++;
      }
    } catch (error) {
      console.error(`Network or parsing error while listing branches for ${repo} at page ${page}:`, error);
      // Network hiccup: return what we have, but stop trying to fetch more pages
      hasMore = false;
    }
  }
  return names;
}

/** Next free loop-t-NN number given existing branch names. Pure. */
export function nextTargetBranchNumber(branches: string[]): number {
  let max = 0;
  for (const name of branches) {
    const m = name.match(/^loop-t-(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return max + 1;
}

// ── Unified diff (pure) ────────────────────────────────────────────────
// The secret-scan gate consumes a unified diff (scanDiff(diffText)). Git
// is not available for remote files, so target mode builds the diff
// itself: trim common prefix/suffix, LCS the remainder (with a size
// guard that falls back to whole-remainder replace), emit standard
// hunks with 3 lines of context.

type DiffOp = { op: " " | "-" | "+"; text: string };

function lcsDiff(a: string[] | undefined | null, b: string[] | undefined | null): DiffOp[] {
  const arrA = a || [];
  const arrB = b || [];

  if (arrA.length === 0 && arrB.length === 0) return [];
  if (arrA.length === 0) return arrB.map((t) => ({ op: "+" as const, text: t }));
  if (arrB.length === 0) return arrA.map((t) => ({ op: "-" as const, text: t }));

  const m = arrA.length;
  const n = arrB.length;
  
  // dp[i][j] = LCS length of a[0..i-1] and b[0..j-1]
  // We use (m+1) x (n+1) size for 1-based indexing convenience in DP logic
  const dp = new Int32Array((m + 1) * (n + 1));
  
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const idx = i * (n + 1) + j;
      if (arrA[i - 1] === arrB[j - 1]) {
        dp[idx] = dp[(i - 1) * (n + 1) + (j - 1)] + 1;
      } else {
        const idx_down = i * (n + 1) + (j - 1);
        const idx_right = (i - 1) * (n + 1) + j;
        dp[idx] = Math.max(dp[idx_down], dp[idx_right]);
      }
    }
  }
  
  const ops: DiffOp[] = [];
  let i = m;
  let j = n;
  
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && arrA[i - 1] === arrB[j - 1]) {
      ops.push({ op: " ", text: arrA[i - 1] });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i * (n + 1) + (j - 1)] >= dp[(i - 1) * (n + 1) + j])) {
      // Move left (insertion into a, or deletion from b perspective)
      ops.push({ op: "+" as const, text: arrB[j - 1] });
      j--;
    } else if (i > 0) {
      // Move up (deletion from a, or insertion into b perspective)
      ops.push({ op: "-" as const, text: arrA[i - 1] });
      i--;
    }
  }
  
  // The traceback builds the diff in reverse order
  return ops.reverse();
}

const CONTEXT = 3;

/**
 * Build a unified diff for (original → proposed). Pure. Capped at
 * maxDiffLines body lines with an explicit truncation marker so the
 * secret-scan gate (and humans) see an honest, bounded artifact.
 */
export function unifiedDiff(
  relPath: string,
  original: string,
  proposed: string,
  maxDiffLines = 400
): string {
  const aLines = original.split("\n");
  const bLines = proposed.split("\n");

  // Trim common prefix/suffix so the DP stays small on localized edits.
  let start = 0;
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) start++;
  let endA = aLines.length;
  let endB = bLines.length;
  while (endA > start && endB > start && aLines[endA - 1] === bLines[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return ""; // no changes at all
  const midA = aLines.slice(start, endA);
  const midB = bLines.slice(start, endB);
  const ops: DiffOp[] = [
    ...aLines.slice(0, start).map((t) => ({ op: " " as const, text: t })),
    ...(start < endA || start < endB ? lcsDiff(midA, midB) : []),
    ...aLines.slice(endA).map((t) => ({ op: " " as const, text: t })),
  ];

  // Precompute the original/new file line number for EVERY op — hunk
  const aNum: number[] = new Array(ops.length);
  const bNum: number[] = new Array(ops.length);
  let aLine = 1;
  let bLine = 1;
  for (let k = 0; k < ops.length; k++) {
    aNum[k] = aLine;
    bNum[k] = bLine;
    if (ops[k].op !== "+") aLine++;
    if (ops[k].op !== "-") bLine++;
  }

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];

  let bodyLines = 0;
  let i = 0;
  while (i < ops.length) {
    // Find the next change.
    while (i < ops.length && ops[i].op === " ") i++;
    if (i >= ops.length) break;
    const hunkStart = Math.max(0, i - CONTEXT);

    // Extend through the change cluster (context gaps <= CONTEXT merge
    // clusters into one hunk), then add up to CONTEXT trailing context.
    let j = i;
    let runCtx = 0;
    let lastChangeEnd = i;
    while (j < ops.length) {
      if (ops[j].op !== " ") {
        runCtx = 0;
        lastChangeEnd = j + 1;
        j++;
      } else {
        runCtx++;
        j++;
        if (runCtx > CONTEXT) break;
      }
    }
    const hunkEnd = Math.min(ops.length, lastChangeEnd + CONTEXT);
    const slice = ops.slice(hunkStart, hunkEnd);

    let aCount = 0;
    let bCount = 0;
    for (const o of slice) {
      if (o.op !== "+") aCount++;
      if (o.op !== "-") bCount++;
    }
    // Standard convention: zero-count sides point at the line BEFORE.
    let aFrom = aNum[hunkStart];
    let bFrom = bNum[hunkStart];
    if (aCount === 0) aFrom = Math.max(0, aFrom - 1);
    if (bCount === 0) bFrom = Math.max(0, bFrom - 1);
    out.push(`@@ -${aFrom},${aCount} +${bFrom},${bCount} @@`);

    let hitCap = false;
    for (const o of slice) {
      if (++bodyLines > maxDiffLines) {
        hitCap = true;
        break;
      }
      out.push(`${o.op}${o.text}`);
    }
    if (hitCap) {
      out.push("[diff truncated by target-mode]");
      break;
    }
    i = hunkEnd;
  }
  return out.join("\n");
}