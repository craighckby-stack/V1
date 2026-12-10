import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
// import { fileURLToPath } from "node:url"; // Removed unused import

// audit 2026-12-09: anchored to this script's own location (the exact
// pattern loop-state.ts uses — path.resolve(dirname(fileURLToPath(...)),
// "..")) instead of process.cwd(). Boot paths that don't cd to the project
// dir first previously healed — or tier-refreshed — the wrong .env and
// .git/info, silently defeating the heal. fileURLToPath is in the tsconfig
// types via @types/node, unlike Bun-only import.meta.dir.
const PROJECT_DIR = path.resolve(path.dirname(import.meta.url), "..");
const ENV_FILE = path.join(PROJECT_DIR, ".env");
const TIER_FILE = path.join(PROJECT_DIR, ".git", "info", "loop-env-tier.env");

/** Keys this heal manages. Only these flow between .env and the tier —
 *  anything else in either file is left untouched. */
const MANAGED_KEYS = ["LOOP_API_KEY"];
const MANAGED_KEYS_SET = new Set(MANAGED_KEYS);

function readKeyed(filePath: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!existsSync(filePath)) return map;

  try {
    const content = readFileSync(filePath, "utf8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(trimmed);
      // Check m and key existence before using them
      if (m && MANAGED_KEYS_SET.has(m[1])) {
        map.set(m[1], m[2]);
      }
    }
  } catch (e) {
    // Provide actionable error context instead of just logging the message
    console.error(`[ENV-HEAL] CRITICAL: Failed to read file ${filePath}. Check permissions or file integrity. Error: ${(e as Error).message}`);
    // treat as empty on read failure
  }
  return map;
}

try {
  const envKeys = readKeyed(ENV_FILE);
  const tierKeys = readKeyed(TIER_FILE);

  // 1. Boot heal: .env is missing a managed key the tier holds → append it.
  const missing: string[] = [];
  
  if (existsSync(ENV_FILE)) {
    const raw = readFileSync(ENV_FILE, "utf8");
    const endsWithNewline = raw.length > 0 && raw.endsWith("\n");

    for (const [key, value] of tierKeys) {
      if (!envKeys.has(key)) {
        // audit: append used to assume the file ends with a newline. The
        // platform-regenerated .env can come back WITHOUT a trailing \n —
        // appending then fuses the last line with this key
        // (DATABASE_URL=…LOOP_API_KEY=xxx), corrupting both. Check the
        // tail and prepend a newline when missing.
        const prefix = endsWithNewline ? "" : "\n";
        try {
          appendFileSync(ENV_FILE, `${prefix}${key}=${value}\n`);
          missing.push(key);
        } catch (e) {
          console.error(`[ENV-HEAL] Failed to append missing key ${key} to ${ENV_FILE}. Error: ${(e as Error).message}`);
          // append failed — stay fail-closed, don't block boot
        }
      }
    }
  } else {
    // If ENV_FILE doesn't exist, we must still append missing keys if tierKeys exist
    if (tierKeys.size > 0) {
      try {
        // Create file and write all missing keys, ensuring trailing newline
        const content = [...tierKeys.entries()]
          .filter(([key]) => !envKeys.has(key))
          .map(([key, value]) => `${key}=${value}\n`)
          .join('');
        writeFileSync(ENV_FILE, content);
        
        // Ensure permissions are set if created
        chmodSync(ENV_FILE, 0o600);
        
        for (const [key] of tierKeys) {
            if (!envKeys.has(key)) {
                missing.push(key);
            }
        }
      } catch (e) {
        console.error(`[ENV-HEAL] Failed to create and write missing keys to ${ENV_FILE}. Error: ${(e as Error).message}`);
        // append failed — stay fail-closed, don't block boot
      }
    }
  }

  if (missing.length > 0) {
    console.log(`[ENV-HEAL] restored ${missing.join(", ")} from wipe-proof tier (.git/info/)`);
  }

  // 2. Tier refresh: .env has managed keys → mirror them into the tier so
  //    an operator rotation survives the next machine restart.
  //    audit 2026-12-09: the refresh used to overwrite the WHOLE tier file,
  //    destroying any non-managed lines and contradicting this file's
  //    header contract ("anything else is left untouched"). Parse the
  //    existing tier, keep every line whose key isn't managed, and write
  //    managed keys plus those preserved lines. Still idempotent: no write
  //    when the composed content is unchanged.
  if (envKeys.size > 0) {
    const currentTierRaw = existsSync(TIER_FILE) ? readFileSync(TIER_FILE, "utf8") : "";
    const preservedLines = currentTierRaw
      .split("\n")
      .filter((line) => {
        const trimmed = line.trim();
        if (trimmed === "") return false;
        const m = /^([A-Z0-9_]+)=/.exec(trimmed);
        return !(m && MANAGED_KEYS_SET.has(m[1]));
      });
    const managedLines = MANAGED_KEYS.filter((k) => envKeys.has(k))
      .map((k) => `${k}=${envKeys.get(k)}`);
    const fresh = [...managedLines, ...preservedLines].join("\n");
    
    // Ensure fresh content ends with a newline if it's not empty, matching writeFileSync behavior
    const finalFresh = fresh.length > 0 ? `${fresh}\n` : "";

    if (currentTierRaw.trim() !== finalFresh.trim()) {
      writeFileSync(TIER_FILE, finalFresh);
      try {
        chmodSync(TIER_FILE, 0o600);
      } catch (e) {
        console.error(`[ENV-HEAL] Failed to set permissions on ${TIER_FILE}. Error: ${(e as Error).message}`);
        // best effort
      }
      console.log("[ENV-HEAL] refreshed wipe-proof tier from .env");
    }
  }
} catch (error) {
  // NEVER block the boot on a heal failure.
  console.error(`[ENV-HEAL] Critical heal failure during initial setup: ${(error as Error).message}`);
}

process.exit(0);