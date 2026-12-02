import { db } from "@/lib/db";
async function main() {
  try {
    const row = await db.llmConfig.findUnique({ where: { id: "singleton" } });
    
    if (row) {
      // Input validation/safety check: Ensure essential fields exist before logging/using them
      // FIX: Changed check from typeof row.geminiApiKey === 'boolean' to check for truthy string presence.
      if (row.geminiModel && typeof row.geminiApiKey === 'string' && row.geminiApiKey.length > 0 && row.lastError !== undefined) {
        console.log("configured:", true);
        // Narrowed payload to essential configuration details
        console.log("model:", row.geminiModel, "hasKey:", !!row.geminiApiKey, "lastError:", row.lastError ?? "N/A");
      } else {
        console.warn("LLM configuration record found, but essential fields (geminiModel, geminiApiKey, lastError) are missing or invalid for 'singleton'.");
      }
    } else {
      console.warn("LLM configuration record with id 'singleton' not found in the database.");
    }
  } catch (e: unknown) {
    let errorMessage: string;
    
    if (e instanceof Error) {
      errorMessage = e.message;
    } else if (typeof e === 'string') {
      errorMessage = e;
    } else {
      // Handle other types (e.g., objects without Error interface) safely by stringifying
      errorMessage = String(e);
    }
    
    // Improved error context for database operation failure
    console.error("CRITICAL: Error during LLM configuration check (DB access failed). Ensure database connection is active and schema is correct. Details:", errorMessage);
  }
}
main();