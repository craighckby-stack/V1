/**
 * op-push-main.ts — one-shot operator push of HEAD to origin main using
 * the loop's own auth pattern (GIT_CONFIG_* env injection; the token is
 * resolved from the DB at runtime, never printed, never persisted).
 */
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { execSync } from "child_process";

const PROJECT_ROOT = "/home/z/my-project";

async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log("FATAL: no stored PAT"); process.exit(1); }

  const auth = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const pushEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: auth,
  };

  const head = execSync("git rev-parse --short HEAD", { cwd: PROJECT_ROOT, encoding: "utf8" }).trim();
  try {
    execSync("git push origin HEAD:refs/heads/main", {
      cwd: PROJECT_ROOT,
      timeout: 90000,
      stdio: "pipe",
      env: pushEnv,
    });
    console.log(`PUSHED ${head} -> craighckby-stack/V1 main`);
  } catch (e) {
    const err = e as { stderr?: Buffer; message?: string };
    console.log(`PUSH FAILED: ${(err.stderr?.toString() ?? err.message ?? String(e)).slice(0, 400)}`);
    process.exit(1);
  }
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });
