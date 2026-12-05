import { db } from "@/lib/db";

/**
 * Validates essential LLM configuration fields for presence and non-empty values.
 * @param row The LLM configuration record.
 * @returns {boolean} True if all essential fields are present and valid.
 */
function validateConfigFields(row: {
  geminiModel?: string;
  geminiApiKey?: string;
  lastError?: string | null;
}): boolean {
  return (
    typeof row.geminiModel === 'string' && row.geminiModel.length > 0 &&
    typeof row.geminiApiKey === 'string' && row.geminiApiKey.length > 0 &&
    row.lastError !== null
  );
}

/**
 * Checks if the LLM configuration row contains all necessary, non-empty, and valid fields.
 * @param row The LLM configuration record.
 * @returns {boolean} True if all essential fields are present and valid.
 */
function isConfigValid(row: {
  geminiModel?: string;
  geminiApiKey?: string;
  lastError?: string | null;
}): boolean {
  return validateConfigFields(row);
}

/**
 * Checks specifically if required fields are missing (null/undefined/empty string) without validating structure.
 * @param row The LLM configuration record.
 * @returns {boolean} True if any essential field is missing or empty.
 */
function isConfigMissing(row: {
  geminiModel?: string;
  geminiApiKey?: string;
  lastError?: string | null;
}): boolean {
  return !validateConfigFields(row);
}

/**
 * Checks the LLM configuration record for the 'singleton' ID and logs status/errors.
 * @returns {Promise<void>}
 */
async function checkLLMConfig() {
  const row = await db.llmConfig.findUnique({ where: { id: "singleton" } });

  if (!row) {
    console.warn("LLM configuration record with id 'singleton' not found in the database.");
    return;
  }

  if (isConfigValid(row)) {
    console.log("configured:", true);
    // Narrowed payload to essential configuration details
    console.log("model:", row.geminiModel, "hasKey:", !!row.geminiApiKey, "lastError:", row.lastError);
  } else if (isConfigMissing(row)) {
    console.warn("LLM configuration record found, but essential fields (geminiModel, geminiApiKey, lastError) are entirely missing or empty for 'singleton'.");
  } else {
    console.warn("LLM configuration record found, but essential fields are invalid (e.g., wrong type) for 'singleton'.");
  }
}

async function main() {
  try {
    await checkLLMConfig();
  } catch (e: unknown) {
    let errorMessage: string;

    if (e instanceof Error) {
      errorMessage = e.message;
    } else {
      // Handle other types (e.g., objects without Error interface) safely by stringifying
      errorMessage = String(e);
    }

    // Improved error context for database operation failure
    console.error("CRITICAL: Error during LLM configuration check (DB access failed). Ensure database connection is active and schema is correct. Details:", errorMessage);
  }
}
main();