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