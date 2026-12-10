/**
 * Idempotent, evidence-limited bootstrap of historical project provenance.
 * Run only after Prisma client generation and the additive schema push.
 */
import { db } from "../src/lib/db";
import { recordProvenanceEvent } from "../src/lib/pipeline/autonomous/provenance-ledger";

async function main() {
  if (!db) {
    console.error("[provenance-seed] Database connection (db) is not available. Cannot seed provenance.");
    process.stdout.write(JSON.stringify({ inserted: 0, totalEvents: 0, note: "Database connection unavailable; no events recorded." }) + "\n");
    process.exitCode = 1; // Explicitly signal failure if DB is missing
    return;
  }

  const operatorId = process.env.LOOP_OPERATOR_ID || "craighckby-stack";
  const operatorDisplay = process.env.LOOP_OPERATOR_DISPLAY || "Project originator (craighckby-stack)";

  if (!process.env.LOOP_OPERATOR_ID && !process.env.LOOP_OPERATOR_DISPLAY) {
    console.warn("[provenance-seed] Warning: Neither LOOP_OPERATOR_ID nor LOOP_OPERATOR_DISPLAY environment variables were set. Using hardcoded defaults. Consider setting these for accurate attribution.");
  }

  const events = [
    {
      actorType: "human" as const,
      actorId: operatorId,
      actorDisplay: operatorDisplay,
      role: "direction",
      activity: "project_origin_recorded",
      verificationStatus: "not_applicable" as const,
      summary: "Human-originated project direction, goals, architecture decisions, integration, operation and acceptance are attributed to the project originator. This is a project-level record, not a claim that the human authored every line.",
      dedupeKey: "bootstrap:human-project-origin:v1",
    },
    {
      actorType: "external_ai" as const,
      actorId: "historical-models-unspecified",
      actorDisplay: "External AI systems (historical assistance; model-level attribution unavailable)",
      role: "design",
      activity: "historical_ai_assistance_recorded",
      verificationStatus: "not_applicable" as const,
      summary: "Historical development involved substantial assistance from external large language models and AI systems. Individual provider/model-to-file attribution is not established by the available historical records and is intentionally left unspecified.",
      dedupeKey: "bootstrap:historical-ai-assistance:v1",
    },
  ];

  // Run event recording in parallel to reduce latency
  const insertionPromises = events.map(event => recordProvenanceEvent(event));
  const results = await Promise.all(insertionPromises);
  const saved = results.filter(Boolean).length;

  let totalEvents: number = saved; // Default total to inserted count

  // Attempt to count existing provenance events if db supports it
  if (db.provenanceEvent && typeof db.provenanceEvent.count === 'function') {
    try {
      const existingCount = await db.provenanceEvent.count();
      totalEvents = existingCount;
    } catch (e) {
      // Log error with context, ensuring we don't crash the seed process
      console.error("[provenance-seed] Error counting existing provenance events: Failed to execute count query on provenanceEvent. Ensure Prisma client is correctly generated and the 'provenanceEvent' model exists in the schema.", e instanceof Error ? e.message : String(e));
    }
  } else {
    console.warn("[provenance-seed] Warning: db.provenanceEvent or its count method is unavailable. Cannot determine total existing events. Reporting inserted count as total.");
  }
  
  process.stdout.write(JSON.stringify({ inserted: saved, totalEvents: totalEvents, note: "Duplicate bootstrap events are left unchanged." }) + "\n");
}

main()
  .catch((error) => {
    console.error("[provenance-seed] Seed process failed during execution:", error instanceof Error ? error.message : String(error));
    process.exitCode = 1; // Ensure exit code is set on failure
  })
  .finally(async () => {
    if (db) {
      await db.$disconnect().catch(() => {
        // Suppress errors during disconnection cleanup
      });
    }
  });