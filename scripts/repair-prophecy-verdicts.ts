import { db } from "@/lib/db";

interface ProphecyMeta {
  selfProphecy?: boolean;
  sameAttempt?: boolean;
  filePath?: string;
  cycleNumber?: number;
  mode?: string;
}

/**
 * Parses the historySnapshot into a ProphecyMeta object with error handling
 */
function parseHistorySnapshot(historySnapshot: string | null): ProphecyMeta {
  if (!historySnapshot) return {};
  try {
    return JSON.parse(historySnapshot) as ProphecyMeta;
  } catch (e) {
    throw new Error(`Failed to parse historySnapshot: ${(e as Error).message}`);
  }
}

/**
 * Safely extracts and validates the filePath from ProphecyMeta.
 * @returns The filePath if valid, otherwise null.
 */
function getProphecyFilePath(meta: ProphecyMeta): string | null {
    if (typeof meta.filePath === "string" && meta.filePath.length > 0) {
        return meta.filePath;
    }
    return null;
}

/**
 * Finds the relevant attempt record from the mutation corpus based on prophecy context.
 * Prioritizes sameAttempt semantics if applicable, otherwise performs a general search.
 */
async function getAttemptFromCorpus(
  pCreatedAt: Date,
  filePath: string,
  meta: ProphecyMeta,
): Promise<{ cycleNumber: number; gateOutcome: string } | null> {
  const shouldCheckSameAttempt = meta.sameAttempt === true && typeof meta.cycleNumber === "number" && meta.cycleNumber > 0;

  if (shouldCheckSameAttempt) {
    // Same lookup semantics as the evaluator's retroactive check.
    const sameAttemptResult = await db.mutationCorpus.findFirst({
      where: { filePath: filePath, cycleNumber: meta.cycleNumber },
      orderBy: { createdAt: "desc" },
      select: { cycleNumber: true, gateOutcome: true },
    });

    if (sameAttemptResult) {
      return sameAttemptResult;
    }
  }

  // Fall back to general search if sameAttempt was not applicable or if sameAttempt was checked but not found.
  return db.mutationCorpus.findFirst({
    where: { filePath: filePath, createdAt: { gte: pCreatedAt } },
    orderBy: { createdAt: "asc" },
    select: { cycleNumber: true, gateOutcome: true },
  });
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");

  const candidates = await db.prophecy.findMany({
    where: { domain: "self-prediction", status: "failed" },
    orderBy: { createdAt: "asc" },
  });

  const mislabeled = candidates.filter(
    (p) => p.evaluation?.startsWith("Deterministic deadline"),
  );
  console.log(
    `Found ${candidates.length} failed self-predictions; ${mislabeled.length} carry deadline-timeout verdicts (the mislabeled class).`,
  );

  let repairedToFulfilled = 0;
  let repairedToFailed = 0;
  let leftAsIs = 0;
  let skippedUnparseable = 0;

  for (const p of mislabeled) {
    let meta: ProphecyMeta;
    try {
      meta = parseHistorySnapshot(p.historySnapshot);
    } catch (e) {
      skippedUnparseable++;
      console.error(`  Skipped prophecy ID ${p.id}: Failed to parse historySnapshot. Error: ${(e as Error).message}`);
      continue;
    }
    
    const filePath = getProphecyFilePath(meta);
    if (!filePath) {
      skippedUnparseable++;
      console.error(`  Skipped prophecy ID ${p.id}: Missing or invalid filePath in snapshot.`);
      continue;
    }

    // Input validation for createdAt before using it in DB queries
    if (!p.createdAt || !(p.createdAt instanceof Date) || isNaN(p.createdAt.getTime())) {
        console.error(`  Skipped prophecy ID ${p.id}: Invalid or missing createdAt timestamp.`);
        leftAsIs++;
        continue;
    }

    let attempt: { cycleNumber: number; gateOutcome: string } | null = null;
    try {
      attempt = await getAttemptFromCorpus(p.createdAt, filePath, meta);
    } catch (e) {
      console.error(`  DB error looking up corpus for prophecy ID ${p.id} (File: ${filePath}): ${(e as Error).message}`);
      leftAsIs++;
      continue;
    }

    if (!attempt) {
      // No attempt on record — the original deadline-failure was honest.
      leftAsIs++;
      continue;
    }

    const verdict: "fulfilled" | "failed" =
      attempt.gateOutcome === "enhanced" ? "fulfilled" : "failed";
    const modeDisplay = meta.mode ?? "refactor"; // Handle missing mode safely
    
    // Input validation for confidence before using it in string formatting
    const confidenceValue = typeof p.confidence === 'number' ? p.confidence.toFixed(2) : 'N/A';

    const evaluation =
      `Retroactive repair (operator, 2026-11-22): the pre-fix evaluator failed this ` +
      `prophecy at its deadline claiming "no attempt occurred", but the MutationCorpus ` +
      `proves the predicted ${modeDisplay} attempt on ${filePath} at ` +
      `cycle ${attempt.cycleNumber} DID run — recorded gateOutcome="${attempt.gateOutcome}". ` +
      `Re-adjudicated deterministically from the corpus (no LLM): the claim "will pass all ` +
      `gates and be enhanced" is ${verdict === "fulfilled" ? "FULFILLED" : "FAILED"} by that ` +
      `attempt's recorded outcome. (Confidence when made: ${confidenceValue}.)`;

    if (apply) {
      await db.prophecy.update({
        where: { id: p.id },
        data: { status: verdict, evaluation, evaluatedAt: new Date() },
      });
    }
    if (verdict === "fulfilled") repairedToFulfilled++;
    else repairedToFailed++;
  }

  console.log(
    `\n${apply ? "APPLIED" : "DRY RUN"}: ${repairedToFulfilled} → fulfilled, ` +
      `${repairedToFailed} → failed (attempt ran but didn't pass), ` +
      `${leftAsIs} left as-is (no attempt on record — honest deadline-failures), ` +
      `${skippedUnparseable} skipped (unparseable/missing snapshot metadata).`,
  );
  if (!apply) console.log("Run with --apply to write these repairs.");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("REPAIR FAILED:", e);
    process.exit(1);
  });