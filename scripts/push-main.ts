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

async function validateGitRepoState() {
  try {
    // Check if there are uncommitted changes
    const status = execSync("git status --porcelain", {
      cwd: PROJECT_ROOT,
      stdio: "pipe",
    });
    if (status.length > 0) {
      const changes = String(status).trim();
      console.error(`[push-main] Error: Working directory is not clean. Found uncommitted changes:\n${changes}`);
      return false;
    }
    return true;
  } catch (err) {
    // Handle execution errors during git status check gracefully
    console.error("[push-main] Error checking git repository state:", err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function main() {
  const target = await getStoredTarget();
  if (!target?.token) {
    console.error("[push-main] No stored push target with token — configure one first (dashboard target config).");
    process.exit(1);
  }

  // Validate git state before proceeding
  const isClean = await validateGitRepoState();
  if (!isClean) {
    console.error("[push-main] Aborting push due to uncommitted changes.");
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
    let stderr = "";
    let stdout = "";

    // Safely extract output from execSync errors when stdio is 'pipe'
    if (err instanceof Error) {
      stderr = err.message; // Fallback to message if specific properties aren't guaranteed
      stdout = err.message; // Fallback for stdout if not explicitly available
    } else if (typeof err === 'object' && err !== null) {
      // Check for common Node.js execSync error structures (though not strictly typed)
      if (typeof (err as { stderr?: string, stdout?: string }).stderr === 'string') {
        stderr = (err as { stderr: string }).stderr;
      }
      if (typeof (err as { stderr?: string, stdout?: string }).stdout === 'string') {
        stdout = (err as { stdout: string }).stdout;
      }
    }
    
    const combinedErrorOutput = `${stdout}\n${stderr}`;
    
    console.error(`[push-main] PUSH FAILED: git push origin main failed. Check git output for details.`);
    console.error("--- Error Details (First 500 chars) ---");
    console.error(combinedErrorOutput.slice(0, 500));
    
    if (err instanceof Error) {
        console.error("--- Full Error Stack ---");
        console.error(err.stack);
    }
    process.exit(1);
  }
}

main();