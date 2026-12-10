/**
 * Backfill Git commit provenance without inventing an author.
 * LOOP commit conventions are recognized; operator commits are attributed
 * to the configured author name; all other commits remain unknown.
 */
import { execFileSync } from "node:child_process";
import { db } from "../src/lib/db";
import { recordProvenanceEvent } from "../src/lib/pipeline/autonomous/provenance-ledger";
import { PROJECT_ROOT } from "../src/lib/pipeline/core/paths";

const RECORD_SEPARATOR = "\u001e";
const FIELD_SEPARATOR = "\u001f";
const MAX_COMMITS = 10000;

async function main() {
  if (MAX_COMMITS <= 0) {
    throw new Error("MAX_COMMITS must be a positive integer.");
  }

  let raw: string;
  try {
    raw = execFileSync("git", [
      "log", `--format=${RECORD_SEPARATOR}%H${FIELD_SEPARATOR}%an${FIELD_SEPARATOR}%aI${FIELD_SEPARATOR}%s`,
      "--name-only", "--no-renames", "-n", String(MAX_COMMITS),
    ], { cwd: PROJECT_ROOT, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 });
  } catch (e) {
    throw new Error(`Failed to execute git log in ${PROJECT_ROOT}: ${e instanceof Error ? e.message : String(e)}`);
  }

  const operatorAuthor = (process.env.LOOP_OPERATOR_GIT_AUTHOR || "").trim().toLowerCase();
  const records = raw.split(RECORD_SEPARATOR).filter((part) => part.trim());
  let inserted = 0;
  let skipped = 0;
  for (const record of records) {
    const lines = record.trim().split(/\r?\n/);
    // Ensure we have at least one line before attempting to split fields
    if (lines.length === 0) continue;

    const fields = (lines.shift() || "").split(FIELD_SEPARATOR);
    const [sha, authorRaw, dateRaw, subjectRaw] = fields;

    if (!sha || !/^[a-f0-9]{40}$/i.test(sha)) {
      skipped++;
      continue;
    }

    const author = (authorRaw || "unknown author").trim().slice(0, 160);
    const subject = (subjectRaw || "(no subject)").trim().slice(0, 200);
    const files = lines.map((line) => line.trim()).filter(Boolean);
    
    const isLoopCommit = /^(Self-enhancement:|self-task\[|test: pin behavior of |memory: lessons\.md export)/i.test(subject);
    const isConfiguredOperator = !!operatorAuthor && author.toLowerCase() === operatorAuthor;
    
    const actorType = isLoopCommit ? "loop" as const : isConfiguredOperator ? "human" as const : "unknown" as const;
    const actorId = isLoopCommit ? "loop-git-history" : isConfiguredOperator ? "configured-git-operator" : `git-author:${author}`;
    
    const occurredAt = dateRaw ? new Date(dateRaw) : undefined;
    const validOccurredAt = Number.isNaN(Date.parse(dateRaw || "")) ? null : occurredAt;

    const saved = await recordProvenanceEvent({
      actorType, actorId, actorDisplay: isLoopCommit ? "LOOP (Git history)" : author,
      role: "operation", activity: "repository_commit_observed",
      repository: "craighckby-stack/V1", commitSha: sha,
      artifactPath: files.length === 1 ? files[0] : null,
      occurredAt: validOccurredAt,
      verificationStatus: "not_applicable",
      summary: `Git history commit observed: ${subject}` ,
      dedupeKey: `git-commit:${sha}`,
      metadata: { author, fileCount: files.length, samplePaths: files.slice(0, 8).join(",") },
    });
    
    if (saved) inserted++; else skipped++;
  }
  process.stdout.write(JSON.stringify({ scanned: records.length, inserted, skipped, maxCommits: MAX_COMMITS }) + "\n");
}

main()
  .catch((error) => {
    console.error("[provenance-git-backfill] failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await db.$disconnect();
    } catch (e) {
      // Suppress disconnection errors as they are non-critical cleanup
      console.error("[provenance-git-backfill] Warning: Failed to disconnect database:", e instanceof Error ? e.message : String(e));
    }
  });