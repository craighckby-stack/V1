/**
 * Shared API validation constants.
 *
 * audit (2026-12-10 cleanup): this module previously also exported
 * `parseBody`, `parseOptionalBody`, `apiError`, and the `ApiError`
 * envelope type — a zod-backed body-validation layer. They had ZERO
 * importers anywhere in the repo (verified by grep: routes hand-roll
 * their own validation + error envelopes instead), so the dead exports,
 * the zod import, and the unused NextResponse import were deleted.
 *
 * What survives is what is actually imported elsewhere:
 *   - REPO_REGEX           — owner/name repo shape (github/* routes,
 *                            autonomous/config, commit-archaeology,
 *                            target/config)
 *   - isRepoRelativePath   — disk-path traversal guard
 *                            (lib/pipeline/autonomous/task-executor.ts)
 */

/** Repo path shape: `owner/name`. Used by push-target, autonomous/config,
 *  pipeline/run, and the github/* routes. */
export const REPO_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Reject paths that escape the repo root. Used by
 *  lib/pipeline/autonomous/task-executor.ts (wired in by the 2026-12-10
 *  audit round — the earlier docstring claiming chat-task/apply used it
 *  was wrong; apply does its own file list handling). */
export function isRepoRelativePath(p: string): boolean {
  if (p.length === 0) return false;
  if (p.startsWith("/")) return false;          // POSIX absolute
  if (p.startsWith("\\")) return false;         // Windows UNC
  if (/^[A-Za-z]:[\\/]/.test(p)) return false;  // Windows drive-letter
  if (p.startsWith("~")) return false;          // home shorthand
  if (p.includes("..")) return false;           // any traversal segment
  return true;
}
