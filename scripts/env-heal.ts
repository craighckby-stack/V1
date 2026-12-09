/**
 * ENV TIER HEAL — runs before `next dev` on EVERY boot path.
 *
 * ROOT CAUSE (2026-12-09 operator lockout): the sandbox platform
 * regenerates .env on every machine resume with only DATABASE_URL —
 * LOOP_API_KEY (the mutation-gate key) vanishes. The wipe-proof tier
 * restore lived in .zscripts/dev.sh, but the paths that actually
 * relaunch the server after a machine resume (the outer keepalive
 * cron and .zscripts/dev-self-restart.sh) run plain `bun run dev`,
 * bypassing dev.sh entirely. Result: the server booted with no
 * LOOP_API_KEY, middleware went fail-closed (503), and the operator
 * was locked out of every mutation — key saves, loop start/stop,
 * reboot, freeze — until manually restored.
 *
 * Fix: make the HEAL part of the dev script itself, so no matter
 * which path boots the server, .env is healed from the tier first:
 *   - .env missing a key the tier has → append (boot heal)
 *   - .env has the key → refresh the tier (operator rotations propagate)
 * The tier lives in .git/info/ (loop-env-tier.env) — the only location
 * proven to survive machine restarts on this platform (same home as
 * the DB tier; documented in .zscripts/dev.sh and push-target.ts).
 *
 * Never throws — a heal failure must not become a boot outage. The
 * server still boots on whatever .env exists (middleware just stays
 * fail-closed, which is the correct posture for a missing key).
 */

import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// audit 2026-12-09: anchored to this script's own location (the exact
// pattern loop-state.ts uses — path.resolve(dirname(fileURLToPath(...)),
// "..")) instead of process.cwd(). Boot paths that don't cd to the project
// dir first previously healed — or tier-refreshed — the wrong .env and
// .git/info, silently defeating the heal. fileURLToPath is in the tsconfig
// types via @types/node, unlike Bun-only import.meta.dir.
const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = path.join(PROJECT_DIR, ".env");
const TIER_FILE = path.join(PROJECT_DIR, ".git", "info", "loop-env-tier.env");

/** Keys this heal manages. Only these flow between .env and the tier —
 *  anything else in either file is left untouched. */
const MANAGED_KEYS = ["LOOP_API_KEY"];

function readKeyed(filePath: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    if (!existsSync(filePath)) return map;
    for (const line of readFileSync(filePath, "utf8").split("\n")) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
      if (m && MANAGED_KEYS.includes(m[1]) && m[2]) map.set(m[1], m[2]);
    }
  } catch {
    /* unreadable file → treat as empty */
  }
  return map;
}

try {
  const envKeys = readKeyed(ENV_FILE);
  const tierKeys = readKeyed(TIER_FILE);

  // 1. Boot heal: .env is missing a managed key the tier holds → append it.
  const missing: string[] = [];
  for (const [key, value] of tierKeys) {
    if (!envKeys.has(key)) {
      try {
        // audit: append used to assume the file ends with a newline. The
        // platform-regenerated .env can come back WITHOUT a trailing \n —
        // appending then fuses the last line with this key
        // (DATABASE_URL=…LOOP_API_KEY=xxx), corrupting both. Check the
        // tail and prepend a newline when missing.
        let prefix = "";
        try {
          if (existsSync(ENV_FILE)) {
            const raw = readFileSync(ENV_FILE, "utf8");
            if (raw.length > 0 && !raw.endsWith("\n")) prefix = "\n";
          }
        } catch {
          /* tail unreadable — the append below surfaces its own failure */
        }
        appendFileSync(ENV_FILE, `${prefix}${key}=${value}\n`);
        missing.push(key);
      } catch {
        /* append failed — stay fail-closed, don't block boot */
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
        return !(m && MANAGED_KEYS.includes(m[1]));
      });
    const managedLines = MANAGED_KEYS.filter((k) => envKeys.has(k))
      .map((k) => `${k}=${envKeys.get(k)}`);
    const fresh = [...managedLines, ...preservedLines].join("\n");
    if (currentTierRaw.trim() !== fresh) {
      writeFileSync(TIER_FILE, `${fresh}\n`);
      try {
        chmodSync(TIER_FILE, 0o600);
      } catch {
        /* best effort */
      }
      console.log("[ENV-HEAL] refreshed wipe-proof tier from .env");
    }
  }
} catch (error) {
  // NEVER block the boot on a heal failure.
  console.error(`[ENV-HEAL] heal failed (non-fatal): ${(error as Error).message}`);
}

process.exit(0);
