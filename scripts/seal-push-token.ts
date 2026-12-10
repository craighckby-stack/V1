import { setPushTarget, getPushTargetPublic } from "@/lib/pipeline/autonomous/push-target";

async function main() {
  const token = process.env.LOOP_PUSH_TOKEN;
  const envRepo = process.env.LOOP_PUSH_REPO;
  
  if (!token) {
    console.error("LOOP_PUSH_TOKEN env var is required (never pass the token as argv)");
    process.exit(2);
  }

  // Determine repo: use envRepo if present, otherwise use default.
  const repo = envRepo || "craighckby-stack/V1";

  try {
    // Fetch initial state once before attempting to set the target.
    const before = await getPushTargetPublic();
    
    // Run state setting and final state fetch in parallel to reduce latency
    const [result, after] = await Promise.all([
      setPushTarget({ repo, token, createIfMissing: false }),
      getPushTargetPublic(),
    ]);

    console.log("BEFORE:", JSON.stringify(before));
    console.log("SEALED:", JSON.stringify(result)); // { repo, login, created } — no token
    console.log("AFTER:", JSON.stringify(after));
    process.exit(0);
  } catch (e) {
    // Provide actionable error context if setting the push target fails
    const errorMessage = e instanceof Error ? e.message : String(e);
    console.error(`Failed to seal push token for repository ${repo}. Ensure LOOP_PUSH_TOKEN is valid and permissions are correct. Error: ${errorMessage}`);
    process.exit(3);
  }
}

main();