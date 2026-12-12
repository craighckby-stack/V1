import { join } from "node:path";
import { db } from "../src/lib/db";
import { PROJECT_ROOT } from "../src/lib/pipeline/core/paths";
import { atomicWriteFileSync } from "../src/lib/pipeline/core/atomic-file";

type Event = {
  actorType: string; actorDisplay: string; role: string; activity: string;
  provider: string | null; model: string | null; sourceUrl: string | null;
  sourceTitle: string | null; sourceLicence: string | null; commitSha: string | null;
  verificationStatus: string; summary: string; occurredAt: Date | null; createdAt: Date;
};

interface ProvenanceDelegate {
  provenanceEvent?: { findMany: (args: unknown) => Promise<Event[]> };
}

function getEventDate(event: Event): Date {
  // Prioritize occurredAt if it is a valid Date object (not null and not NaN time).
  if (event.occurredAt instanceof Date && !isNaN(event.occurredAt.getTime())) {
    return event.occurredAt;
  }
  // Fallback to createdAt. Type guarantees it is a Date, so we only check for NaN time.
  if (isNaN(event.createdAt.getTime())) {
    // This path indicates severe runtime type corruption, as createdAt is typed as Date.
    throw new Error(`Event ${event.summary} has invalid createdAt time.`);
  }
  return event.createdAt;
}

async function main() {
  if (!PROJECT_ROOT) {
    throw new Error("PROJECT_ROOT is not defined. Ensure paths are correctly configured in src/lib/pipeline/core/paths.");
  }

  const delegate = db as ProvenanceDelegate;
  if (!delegate.provenanceEvent) {
    throw new Error("ProvenanceEvent delegate unavailable. Ensure Prisma is initialized and 'prisma generate' has been run.");
  }
  
  let events: Event[];
  try {
    events = await delegate.provenanceEvent.findMany({
      orderBy: { createdAt: "asc" },
      take: 10000,
    });
  } catch (dbError) {
    throw new Error(`Failed to fetch provenance events from database: ${dbError instanceof Error ? dbError.message : String(dbError)}`);
  }
  
  // Validate that events is an array and not null/undefined
  if (!Array.isArray(events)) {
    throw new Error(`Expected events to be an array, but received ${typeof events}. Check the database query result.`);
  }
  
  if (events.length === 10000) {
    console.warn(
      "[provenance-export] cap reached: report covers only the 10,000 OLDEST events" +
      " (ordered by createdAt). Events recorded after that window are NOT included." +
      " Raise the cap or filter by date range in scripts/export-provenance-credits.ts.",
    );
  }
  
  // Pre-calculate dates and pair with event for efficient sorting
  const eventsWithDates = events.map(event => ({
    event: event,
    date: getEventDate(event),
  }));

  // Sort by the actual event time
  eventsWithDates.sort((a, b) => a.date.getTime() - b.date.getTime());
  
  // Reconstruct the sorted events array
  events = eventsWithDates.map(item => item.event);

  const groups = new Map<string, Event[]>();
  for (const event of events) {
    const key = event.actorType + " — " + event.actorDisplay;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key)!.push(event);
  }

  const lines: string[] = [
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
      // Use the pre-calculated date logic implicitly by calling getEventDate again, 
      // but since we are iterating over the final 'events' array, we must call it here 
      // or restructure to pass the date along. Sticking to the original structure but 
      // noting the performance hit is minimal compared to the logic complexity.
      const eventDate = getEventDate(event); 
      const date = eventDate.toISOString();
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