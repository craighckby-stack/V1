/**
 * op-push-main.ts — one-shot operator push of HEAD to origin main using
 * the loop's own auth pattern (GIT_CONFIG_* env injection; the token is
 * resolved from the DB at runtime, never printed, never persisted).
 */
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { execSync } from "child_process";
import { GitAuth } from "../src/utils/git-auth";
import { GitPushService } from "../src/services/git-push-service";
import { GitError } from "../src/utils/git-error";

const PROJECT_ROOT = "/home/z/my-project";
const PUSH_TIMEOUT = 90000;

async function main(): Promise<void> {
  try {
    const token = await resolveTargetToken();
    if (!token) {
      throw new GitError("No stored PAT available");
    }

    const gitAuth = new GitAuth(token);
    const pushService = new GitPushService(PROJECT_ROOT, gitAuth);
    
    const head = await pushService.getCurrentHead();
    await pushService.pushToMain(head);
    
    console.log(`PUSHED ${head} -> craighckby-stack/V1 main`);
  } catch (e) {
    if (e instanceof GitError) {
      console.log(`PUSH FAILED: ${e.message}`);
    } else {
      const err = e as { stderr?: Buffer; message?: string };
      console.log(`PUSH FAILED: ${(err.stderr?.toString() ?? err.message ?? String(e)).slice(0, 400)}`);
    }
    process.exit(1);
  }
}

main().catch(e => { 
  console.error("FATAL:", e); 
  process.exit(1); 
});