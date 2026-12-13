/**
 * scripts/push-main.ts — operator utility: push local main to origin/main
 * using the loop's stored push target (sealed PAT in the vault/DB).
 *
 * The loop pushes per-branch (loop-NN) but never advances main. This
 * script closes the gap after operator merges. Uses the same env-injected
 * auth as push-target.ts (token never on the command line).
 */
import { getStoredTarget } from "../src/lib/pipeline/autonomous/push-target";
import { execSync } from "node:child_process";
import { PROJECT_ROOT } from "../src/lib/pipeline/core/paths";

function getGitCommandOutput(err: unknown | undefined | null): { stdout: string; stderr: string } {
  if (err === undefined || err === null) {
    return { stdout: "", stderr: "" };
  }
  if (err instanceof Error) {
    // Check if the error object itself carries stdout/stderr (common with stdio: 'pipe')
    const errorObj = err as { stderr?: string; stdout?: string };
    return {
      stdout: errorObj.stdout || err.message || "",
      stderr: errorObj.stderr || err.message || "",
    };
  }
  if (typeof err === 'object' && err !== null) {
    // Fallback for non-Error objects that might contain stdout/stderr properties
    const errorObj = err as { stderr?: string; stdout?: string };
    return {
      stdout: errorObj.stdout || "",
      stderr: errorObj.stderr || "",
    };
  }
  // Fallback for primitives or unexpected types
  return { stdout: "", stderr: String(err) };
}

async function validateGitRepoState() {
  try {
    // Check if there are uncommitted changes
    const _status = execSync("git status --porcelain", {
      cwd: PROJECT_ROOT,
      stdio: "pipe",
    });
    if (_status.length > 0) {
      const changes = String(_status).trim();
      console.error(`[push-main] Error: Working directory is not clean. Found uncommitted changes:\n${changes}`);
      return false;
    }
    return true;
  } catch (err) {
    // Handle execution errors during git status check gracefully
    const { stderr } = getGitCommandOutput(err);
    console.error(`[push-main] Error checking git repository state: ${stderr}`);
    return false;
  }
}

async function checkRemoteDivergence(): Promise<boolean> {
    try {
        // Ensure local tracking branches are up-to-date before checking status
        execSync("git fetch origin", {
            cwd: PROJECT_ROOT,
            stdio: "pipe",
        });

        // First, check if origin/main exists to avoid errors on fresh repos.
        // audit 2026-12-09: the ls-remote output was previously discarded, so
        // this check asserted nothing. Capture it — empty output means
        // origin/main is missing: nothing to diverge from, so the push may
        // proceed (it will create the branch).
        const lsRemoteOut = String(execSync("git ls-remote origin main", {
            cwd: PROJECT_ROOT,
            stdio: "pipe",
        }));
        if (lsRemoteOut.trim() === "") {
            console.log("[push-main] origin/main does not exist yet — nothing to diverge from; push will create it.");
            return true;
        }

        // Check if local main is ahead of or equal to origin/main
        const status = execSync("git status -uno", {
            cwd: PROJECT_ROOT,
            stdio: "pipe",
        });
        const statusStr = String(status);

        // Check for divergence or being behind (e.g., "Your branch is behind 'origin/main' by X commits, and can be fast-forwarded.")
        // audit 2026-12-09: git prints lowercase "have diverged" — the old
        // includes("Diverged") never matched, so divergence never aborted.
        if (statusStr.includes("Your branch is behind") || /diverged/i.test(statusStr)) {
            console.error("[push-main] Error: Local main branch is behind or diverged from origin/main. Please pull/rebase first.");
            return false;
        }
        return true;
    } catch (err) {
        const { stderr } = getGitCommandOutput(err);
        console.error(`[push-main] Error checking remote divergence: ${stderr}`);
        return false;
    }
}

async function main() {
  const target = await getStoredTarget();
  if (!target?.token) {
    console.error("[push-main] No stored push target with token — configure one first (dashboard target config).");
    process.exit(1);
  }

  // Run checks in parallel to reduce latency, as they are independent operations.
  const [isClean, canPush] = await Promise.all([
    validateGitRepoState(),
    checkRemoteDivergence(),
  ]);

  // Validate git state before proceeding
  if (!isClean) {
    console.error("[push-main] Aborting push due to uncommitted changes.");
    process.exit(1);
  }

  // Check for remote divergence before pushing
  if (!canPush) {
    console.error("[push-main] Aborting push due to remote divergence. Resolve conflicts locally.");
    process.exit(1);
  }

  console.log(`[push-main] pushing main → ${target.repo}`);
  const auth = `Authorization: Basic ${Buffer.from(`x-access-token:${target.token}`).toString("base64")}`;
  const pushEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: auth,
  };
  try {
    const out = execSync("git push origin main", {
      cwd: PROJECT_ROOT,
      timeout: 120_000,
      stdio: "pipe",
      env: pushEnv,
    });
    console.log("[push-main] PUSH OK:", String(out).slice(0, 300));
    process.exit(0);
  } catch (err) {
    const { stdout, stderr } = getGitCommandOutput(err);
    const combinedErrorOutput = `${stdout}\n${stderr}`;
    
    console.error(`[push-main] PUSH FAILED: git push origin main failed. Review output below for specific Git errors.`);
    console.error("--- Error Details (First 500 chars) ---");
    console.error(combinedErrorOutput.slice(0, 500));
    
    if (err instanceof Error) {
        console.error("--- Full Error Stack ---");
        console.error(err.stack);
    } else {
        // Log non-Error objects as string representation for consistency
        console.error("--- Full Error Details ---");
        console.error(String(err));
    }
    process.exit(1);
  }
}

// audit 2026-12-09: the floating main() promise could reject unobserved and
// exit 0 — copy seal-push-token.ts's catch so failures exit non-zero.
main().catch((e) => {
  const errorMessage = e instanceof Error ? e.message : String(e);
  console.error("[push-main] ERR during initialization or final execution:", errorMessage);
  process.exit(1);
});