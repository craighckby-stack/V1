/**
 * Export a human-readable credits report from provenance events.
 * The generated report is separate from the hand-maintained CREDITS.md.
 */
import { join } from "node:path";
import { db } from "../src/lib/db";
import { PROJECT_ROOT } from "../src/lib/pipeline/core/paths";
// audit 2026-12-09: atomic write (tmp + rename) — same helper run-batch.ts
// and loop-state.ts use. A bare writeFileSync could leave a torn
// GENERATED-CREDITS.md visible if the process dies mid-write.
import { atomicWriteFileSync } from "../src/lib/pipeline/core/atomic-file";

type Event = {
  actorType: string; actorDisplay: string; role: string; activity: string;
  provider: string | null; model: string | null; sourceUrl: string | null;
  sourceTitle: string | null; sourceLicence: string | null; commitSha: string | null;
  verificationStatus: string; summary: string; occurredAt: Date | null; createdAt: Date;
};

async function main() {
  const delegate = (db as unknown as {
    provenanceEvent?: { findMany: (args: unknown) => Promise<Event[]> };
  }).provenanceEvent;
  if (!delegate) throw new Error("ProvenanceEvent delegate unavailable; run prisma generate first.");
  const events = await delegate.findMany({
    orderBy: { createdAt: "asc" },
    take: 10000,
  });
  // Silent truncation would make the report claim completeness it does not
  // have: orderBy createdAt ASC + take keeps the OLDEST slice, so recent
  // events would be missing without any signal. Loud cap instead.
  if (events.length === 10000) {
    console.warn(
      "[provenance-export] cap reached: report covers only the 10,000 OLDEST events" +
      " (ordered by createdAt). Events recorded after that window are NOT included." +
      " Raise the cap or filter by date range in scripts/export-provenance-credits.ts.",
    );
  }
  events.sort((a, b) => new Date(a.occurredAt ?? a.createdAt).getTime() - new Date(b.occurredAt ?? b.createdAt).getTime());
  const groups = new Map<string, Event[]>();
  for (const event of events) {
    const key = event.actorType + " — " + event.actorDisplay;
    const list = groups.get(key) ?? [];
    list.push(event);
    groups.set(key, list);
  }

  const lines = [
    "# Generated Credits and Provenance",
    "",
    "> Generated from the runtime provenance ledger. This report reflects recorded evidence only; it is not a substitute for third-party licence notices.",
    "",
    `Generated: ${new Date().toISOString()}`,
    `Recorded events: ${events.length}`,
    "",
  ];
  for (const [actor, records] of groups) {
    lines.push(`## ${actor}`, "");
    for (const event of records) {
      const eventDate = event.occurredAt ?? event.createdAt;
      const date = eventDate instanceof Date ? eventDate.toISOString() : String(eventDate);
      const source = event.sourceTitle || event.provider || event.model;
      const refs = [
        source ? `Source/provider: ${source}` : "",
        event.sourceUrl ? `URL: ${event.sourceUrl}` : "",
        event.sourceLicence ? `Licence: ${event.sourceLicence}` : "",
        event.commitSha ? `Commit: ${event.commitSha}` : "",
      ].filter(Boolean).join(" · ");
      lines.push(`- **${date} — ${event.role}/${event.activity}** [${event.verificationStatus}]: ${event.summary}`);
      if (refs) lines.push(`  - ${refs}`);
    }
    lines.push("");
  }
  lines.push(
    "## Attribution limits",
    "",
    "- A provider call proves that a response was received, not that its output was adopted.",
    "- A LOOP proposal is not an adopted capability until the ledger records the subsequent gate and commit evidence.",
    "- Historical provider/model attribution remains unknown unless supported by source records.",
    "- Dependency and upstream licence obligations remain governed by their original licences and notices.",
    "",
  );
  const output = join(PROJECT_ROOT, "docs", "GENERATED-CREDITS.md");
  atomicWriteFileSync(output, lines.join("\n"));
  process.stdout.write(`Wrote ${output} from ${events.length} ledger events.\n`);
}

main()
  .catch((error) => {
    console.error("[provenance-export] failed:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect().catch(() => undefined);
  });
