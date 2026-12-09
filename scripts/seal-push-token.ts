/**
 * Operator utility — seal a fresh GitHub PAT into the push-target vault
 * WITHOUT the token ever touching a tracked file, argv, or a log.
 *
 * Usage:
 *   LOOP_PUSH_TOKEN=ghp_... LOOP_PUSH_REPO=owner/name bun run scripts/seal-push-token.ts
 *
 * The token is read from the environment, verified against GitHub /user,
 * and stored via setPushTarget (AES-256-GCM sealed in .git/info/ + DB tiers).
 * It is never echoed — only the public outcome is printed.
 */
import { setPushTarget, getPushTargetPublic } from "@/lib/pipeline/autonomous/push-target";

async function main() {
  const token = process.env.LOOP_PUSH_TOKEN?.trim();
  const envRepo = process.env.LOOP_PUSH_REPO?.trim();
  
  if (!token) {
    console.error("LOOP_PUSH_TOKEN env var is required (never pass the token as argv)");
    process.exit(2);
  }

  // Determine repo: use envRepo if present, otherwise use default.
  const repo = envRepo || "craighckby-stack/V1";

  try {
    // Run initial and final state fetches in parallel to reduce latency
    const [before, result, after] = await Promise.all([
      getPushTargetPublic(),
      setPushTarget({ repo, token, createIfMissing: false }),
      getPushTargetPublic(),
    ]);

    console.log("BEFORE:", JSON.stringify(before));
    console.log("SEALED:", JSON.stringify(result)); // { repo, login, created } — no token
    console.log("AFTER:", JSON.stringify(after));
    process.exit(0);
  } catch (e) {
    // Provide actionable error context if setting the push target fails
    console.error(`Failed to seal push token for repository ${repo}. Error:`, e instanceof Error ? e.message : String(e));
    process.exit(3);
  }
}

main().catch((e) => {
  console.error("ERR during initialization or final execution:", e instanceof Error ? e.message : String(e));
  process.exit(3);
});