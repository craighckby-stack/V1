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
  const raw = execFileSync("git", [
    "log", `--format=${RECORD_SEPARATOR}%H${FIELD_SEPARATOR}%an${FIELD_SEPARATOR}%aI${FIELD_SEPARATOR}%s`,
    "--name-only", "--no-renames", "-n", String(MAX_COMMITS),
  ], { cwd: PROJECT_ROOT, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 });

  if (!raw || raw.trim() === "") {
    process.stdout.write(JSON.stringify({ scanned: 0, inserted: 0, skipped: 0, maxCommits: MAX_COMMITS, warning: "No git output received" }) + "\n");
    return;
  }

  const operatorAuthor = (process.env.LOOP_OPERATOR_GIT_AUTHOR || "").trim().toLowerCase();
  const records = raw.split(RECORD_SEPARATOR).filter((part) => part.trim());
  let initialSkips = 0;
  const provenancePromises: Promise<boolean>[] = [];

  for (const record of records) {
    const lines = record.trim().split(/\r?\n/);
    const fields = (lines.shift() || "").split(FIELD_SEPARATOR);
    const [sha, authorRaw, dateRaw, subjectRaw] = fields;
    if (!sha || !/^[a-f0-9]{40}$/i.test(sha)) { 
        initialSkips++; 
        console.warn(`[provenance-git-backfill] Skipping record with invalid SHA format: ${sha}`);
        continue; 
    }
    const author = (authorRaw || "unknown author").trim().slice(0, 160);
    const subject = (subjectRaw || "(no subject)").trim().slice(0, 200);
    const files = lines.map((line) => line.trim()).filter(Boolean);
    const isLoopCommit = /^(Self-enhancement:|self-task\[|test: pin behavior of |memory: lessons\.md export)/i.test(subject);
    const isConfiguredOperator = !!operatorAuthor && author.toLowerCase() === operatorAuthor;
    const actorType = isLoopCommit ? "loop" as const : isConfiguredOperator ? "human" as const : "unknown" as const;
    const actorId = isLoopCommit ? "loop-git-history" : isConfiguredOperator ? "configured-git-operator" : `git-author:${author}`;
    
    const occurredAt = dateRaw ? (Number.isNaN(Date.parse(dateRaw)) ? null : new Date(dateRaw)) : null;

    const promise = recordProvenanceEvent({
      actorType, actorId, actorDisplay: isLoopCommit ? "LOOP (Git history)" : author,
      role: "operation", activity: "repository_commit_observed",
      repository: "craighckby-stack/V1", commitSha: sha,
      artifactPath: files.length === 1 ? files[0] : null,
      occurredAt: occurredAt,
      verificationStatus: "not_applicable",
      summary: `Git history commit observed: ${subject}` ,
      dedupeKey: `git-commit:${sha}`,
      metadata: { author, fileCount: files.length, samplePaths: files.slice(0, 8).join(",") },
    }).then(saved => saved);

    provenancePromises.push(promise);
  }

  const results = await Promise.all(provenancePromises);
  
  const inserted = results.filter(saved => saved).length;
  const insertionSkips = provenancePromises.length - inserted;
  const skipped = initialSkips + insertionSkips;

  process.stdout.write(JSON.stringify({ scanned: records.length, inserted, skipped, maxCommits: MAX_COMMITS }) + "\n");
}

main()
  .catch((error) => {
    console.error("[provenance-git-backfill] failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect().catch(() => undefined);
  });