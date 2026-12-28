/**
 * One-off: TEST the target-repo pipeline against an external repo with a
 * DRY RUN — full gate chain (scan → LLM → mutation-guard → structural →
 * ast-diff strict → syntax → secret-scan → debate tribunal) but stops
 * BEFORE any branch/commit, so ZERO writes land on the target repo.
 *
 * Usage:  bun run scripts/test-target-dry.ts <owner/repo>
 */
import {
  getTargetConfig,
  setTargetConfig,
  clearTargetConfig,
  resolveTargetToken,
} from "@/lib/pipeline/target/target-store";
import { getRepoDefaultBranch } from "@/lib/pipeline/target/target-github";
import { runTargetMutation } from "@/lib/pipeline/target/target-runner";

const DEFAULT_REPO = "craighckby-stack/Wonder-Craig-Game-Demo";
const providedRepo = process.argv[2];
// Input validation: Ensure REPO is not empty/whitespace if provided, otherwise use default.
const REPO = providedRepo ? providedRepo.trim() : DEFAULT_REPO;

async function fetchTokenAndBranch(repo: string) {
  // Fetch token and attempt initial branch fetch in parallel for latency reduction
  const [token, branchWithoutToken] = await Promise.all([
    resolveTargetToken(),
    getRepoDefaultBranch(repo, null),
  ]);
  
  console.log(`      token resolved: ${token ? `yes (len ${token.length})` : "no — anonymous"}`);
  
  let finalBranch = branchWithoutToken;
  
  if (!finalBranch && token) {
    // If branch fetch failed without token, try again with token if available
    console.log("      retrying branch fetch with token...");
    const branchWithToken = await getRepoDefaultBranch(repo, token);
    finalBranch = branchWithToken;
    console.log(`      default branch (with token): ${finalBranch ?? "(unreachable)"}`);
  }

  return { token, branch: finalBranch };
}

async function main() {
  // Input validation: Check if providedRepo was present but resulted in an empty string after trimming.
  if (providedRepo !== undefined && providedRepo.trim() === "") {
    console.log(`Error: Repository argument provided is empty or whitespace. Please provide a valid owner/repo string.`);
    process.exitCode = 1;
    return;
  }

  // Input validation: Check if REPO format is valid (contains exactly one '/')
  if (!REPO.includes('/') || REPO.split('/').length !== 2) {
    console.log(`Error: Invalid repository format. Expected "owner/repo", got: ${REPO}`);
    process.exitCode = 1;
    return;
  }

  if (REPO === DEFAULT_REPO && !providedRepo) {
    console.log(`Warning: No repository owner/repo provided. Using default: ${DEFAULT_REPO}`);
  }

  console.log(`\n================ TARGET DRY-RUN TEST ================`);
  console.log(`repo: ${REPO}`);
  console.log(`mode: DRY RUN (zero writes to target repo)`);
  console.log(`====================================================\n`);

  let configSetSuccessfully = false;

  // audit 2026-12-09: snapshot the operator's pre-existing target config so
  // the rollback paths below RESTORE it instead of destroying it — the old
  // clearTargetConfig() calls erased a config this script never set.
  const previousConfig = await getTargetConfig();

  // STEP 1 — verify reachability using the operator's stored PAT (sealed),
  // which resolveTargetToken reuses server-side. Abort if not reachable.
  console.log("[1/3] verifying reachability with stored token...");
  
  try {
    const { branch } = await fetchTokenAndBranch(REPO);
    
    if (!branch) {
      console.log(`\n[!] REPO NOT REACHABLE — aborting. The repo may be`);
      console.log(`    private and no usable token is stored, or GitHub rate-limited.`);
      // audit 2026-12-09: setTargetConfig has not run on this path, so the
      // stored config is untouched — there is nothing to roll back. The old
      // clearTargetConfig() here destroyed the operator's pre-existing config.
      process.exitCode = 1;
      return;
    }
    
    // STEP 2: Set config only after successful reachability check.
    console.log("[2/3] setting target config (validate + persist)...");
    const saved = await setTargetConfig(REPO, branch);
    console.log(`      persisted repo: ${saved.repo}`);
    console.log(`      persisted branch: ${saved.branch}`);
    configSetSuccessfully = true;

    // STEP 3 — DRY-RUN the full gated pipeline. No branch, no commit, no push.
    console.log("[3/3] running DRY-RUN mutation (full gate chain, no write-back)...\n");
    const result = await runTargetMutation({ dryRun: true });

    console.log(`\n================ RESULT ================`);
    console.log(`ok:             ${result.ok}`);
    console.log(`status:         ${result.status}`);
    console.log(`repo:           ${result.repo ?? "(none)"}`);
    console.log(`file:           ${result.file ?? "(none)"}`);
    console.log(`would-branch:   ${result.branch ?? "(none)"}`);
    console.log(`commitSha:      ${result.commitSha ?? "(none)"}`);
    console.log(`secretFindings: ${result.secretFindings ?? 0}`);
    console.log(`debate:         ${JSON.stringify(result.debate) ?? "(none)"}`);
    
    const errorMsg = result.error || result.reason || "(none)";
    console.log(`error/reason:   ${errorMsg}`);

    if (result.findings && result.findings.length) {
      console.log(`\nfindings on ${result.file}:`);
      for (const f of result.findings) {
        console.log(`  - [${f.kind}] line ${f.line}: ${f.evidence}`);
      }
    }

    if (result.gates && result.gates.length) {
      console.log(`\ngate chain:`);
      for (const g of result.gates) {
        console.log(`  - ${g.gate}: ${g.status} (${g.durationMs}ms)`);
      }
      if (result.gateErrors && result.gateErrors.length) {
        console.log(`gate errors (first 5):`);
        for (const e of result.gateErrors) console.log(`  ! ${e.slice(0, 200)}`);
      }
    }

    console.log(`\n================ PIPELINE TRACE ================`);
    for (const l of result.log) console.log(`  ${l}`);

    console.log(`\n================ DONE ================`);
    console.log(`Dry-run complete. ZERO writes were made to ${REPO}.`);
    console.log(`Target config is left SET so a real run is one command away:`);
    console.log(`  • console: 'target run'   (creates branch loop-t-NN + 1 commit)`);
    console.log(`  • console: 'target off'    (disconnect the target)`);
    console.log(`  • API:     POST /api/target/run   (with x-loop-key if LOOP_API_KEY set)`);
    console.log(`=======================================\n`);
  } catch (error) {
    console.log(`\n[!] FATAL: An unhandled error occurred during the dry-run test.`);
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.log(`    Error: ${errorMessage}`);
    
    // Roll back the dry-run borrow: restore the operator's pre-existing
    // config if the test overwrote it (audit 2026-12-09 — the old
    // clearTargetConfig() destroyed a config this script never owned),
    // clearing only when there was none.
    if (configSetSuccessfully) {
        if (previousConfig) {
            await setTargetConfig(previousConfig.repo, previousConfig.branch)
                .catch(e => console.log(`Warning: Failed to restore previous target config after error: ${String(e)}`));
        } else {
            await clearTargetConfig().catch(e => console.log(`Warning: Failed to clear target config after error: ${String(e)}`));
        }
    }
    process.exitCode = 2;
  }
}

main().catch((e) => {
  console.log("\nFATAL: An unhandled error occurred during the dry-run test.");
  console.log(`Error: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 2;
});