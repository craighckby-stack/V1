// Temporary operator helper: push HEAD of a given checkout (worktree) to origin main
// using the loop's own auth pattern (token resolved at runtime, never printed).
import { resolveTargetToken } from "../src/lib/pipeline/target/target-store";
import { execSync } from "child_process";

const cwd = process.argv[2];
if (!cwd) { console.log("usage: bun scripts/op-push-cwd.ts <checkout-dir>"); process.exit(2); }

async function main(): Promise<void> {
  const token = await resolveTargetToken();
  if (!token) { console.log("FATAL: no stored PAT"); process.exit(1); }
  const auth = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const pushEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http://https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: auth,
  };
  const head = execSync("git rev-parse --short HEAD", { cwd, encoding: "utf8" }).trim();
  try {
    execSync("git push origin HEAD:refs/heads/main", { cwd, timeout: 120000, stdio: "pipe", env: pushEnv });
    console.log(`PUSHED ${head} -> craighckby-stack/V1 main`);
  } catch (e) {
    const err = e as { stderr?: Buffer; message?: string };
    console.log(`PUSH FAILED: ${(err.stderr?.toString() ?? err.message ?? String(e)).slice(0, 400)}`);
    process.exit(1);
  }
}
main().catch(e => { console.error("FATAL:", e instanceof Error ? e.message : e); process.exit(1); });
