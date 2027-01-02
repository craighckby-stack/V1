/**
 * Target Store — persistent configuration for external-target mode.
 *
 * Uses the SystemFlag KV table (the generic key/value store the duress
 * and hot-swap systems already use) so NO schema migration is needed —
 * important because the dev server and loop worker run against the live
 * DB and `db:push` mid-flight is operator-level risk.
 *
 * Keys:
 *   target-repo:config    → JSON TargetRepoConfig (repo, base branch)
 *   target-repo:last-run  → JSON TargetRunRecord (the honest audit trail)
 *
 * Token resolution: a client-supplied token wins (the /api/github/*
 * routes' contract via getUsableToken), else the SEALED push-target PAT
 * the operator already configured via [CONFIG] is reused (opened
 * server-side via getStoredTarget, NEVER returned to any client), else
 * null → unauthenticated access (public repos only, GitHub's 60 req/hr).
 *
 * This module is the ONLY place target-mode config lives. The runner and
 * the routes both go through it, so `target off` truly disconnects every
 * entry point at once.
 */

import { db } from "@/lib/db";
import { getStoredTarget } from "../autonomous/push-target";

export interface TargetRepoConfig {
  /** owner/name (normalized — no scheme, no .git suffix). */
  repo: string;
  /** Base branch mutations are derived from. null = repo default. */
  branch: string | null;
}

export type TargetRunStatus =
  | "pushed"
  | "rejected"
  | "no-work"
  | "dry-run"
  | "failed";

export interface TargetRunRecord {
  at: string;
  repo: string;
  status: TargetRunStatus;
  /** Target-repo-relative path attempted, when one was chosen. */
  file?: string;
  /** Branch the mutation landed on (pushed) or would have landed on. */
  branch?: string;
  commitSha?: string;
  /** Short honest reason for the status (gate name, error, …). */
  reason?: string;
}

const CONFIG_KEY = "target-repo:config";
const LAST_RUN_KEY = "target-repo:last-run";

/** Normalize "https://github.com/owner/name.git" → "owner/name". */
export function normalizeTargetRepo(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
}

/** owner/name — letters, digits, dot, dash, underscore; no "..", no spaces. */
export function validTargetRepoFormat(repo: string): boolean {
  if (!repo || repo.includes("..") || repo.length > 120) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo);
}

/** Branch ref sanity: no whitespace, no leading '-', no "..", ≤120 chars. */
export function validTargetBranchFormat(branch: string): boolean {
  if (!branch || branch.length > 120) return false;
  if (/[\s~^:?*[\\\u0000-\u001f]/.test(branch)) return false;
  if (branch.startsWith("-") || branch.endsWith(".lock") || branch.includes("..")) return false;
  return true;
}

/** Helper to check if a branch is valid (true/false result). */
export function isTargetBranchValid(branch: string): boolean {
  return validTargetBranchFormat(branch);
}

/** audit 2026-12-09: moved here from api/target/config/route.ts — exporting
 *  non-handler functions from a route.ts breaks Next's route-type validation
 *  on build, and the route copies had drifted (see isRepoConfigured below). */
export async function isTargetConfigured(): Promise<boolean> {
  const config = await getTargetConfig();
  return !!config;
}

/** True only when the configured target IS this repo (the config object is
 *  { repo, branch } — indexing it BY the repo string (the old route copy)
 *  was always undefined, so the check returned false for the very repo it
 *  was configured with). */
export async function isRepoConfigured(repo: string): Promise<boolean> {
  const config = await getTargetConfig();
  return !!config && config.repo === repo;
}

/** Read the target config (null = not configured). */
export async function getTargetConfig(): Promise<TargetRepoConfig | null> {
  try {
    const row = await db.systemFlag.findUnique({ where: { key: CONFIG_KEY } });
    if (!row || !row.value) return null;
    
    const parsed = JSON.parse(row.value) as TargetRepoConfig;
    
    // Validate parsed object structure and required fields
    if (!parsed || typeof parsed !== 'object' || !parsed.repo || !validTargetRepoFormat(parsed.repo)) {
      console.error(`Target config found but invalid format for key ${CONFIG_KEY}. Missing required fields or invalid repo format. Parsed data:`, parsed);
      return null;
    }
    
    // Validate branch field if present (null is valid, string must pass format check)
    if (parsed.branch !== null && typeof parsed.branch === 'string' && !validTargetBranchFormat(parsed.branch)) {
      console.error(`Target config found but invalid branch format for key ${CONFIG_KEY}. Branch: ${parsed.branch}`);
      return null;
    }
    
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`Failed to parse target config JSON for key ${CONFIG_KEY}. Check DB value integrity. Error:`, error);
    } else {
      console.error(`Database error while fetching target config ${CONFIG_KEY}:`, error);
    }
    return null;
  }
}

/** Check if target config exists without parsing or validating content. */
export async function isTargetConfigPresent(): Promise<boolean> {
  const row = await db.systemFlag.findUnique({ where: { key: CONFIG_KEY } });
  return !!row && !!row.value;
}

/** Check if target config exists but has no valid repository defined. */
export async function isTargetConfigEmpty(): Promise<boolean> {
    const row = await db.systemFlag.findUnique({ where: { key: CONFIG_KEY } });
    if (!row || !row.value) return false;
    
    try {
        const config = JSON.parse(row.value) as TargetRepoConfig;
        // Check for existence of repo after successful parsing
        return !config || typeof config !== 'object' || !config.repo || !validTargetRepoFormat(config.repo);
    } catch (e) {
        // If parsing fails, it's not a valid configuration, so it's effectively "empty" or invalid
        console.error(`Failed to parse target config JSON for key ${CONFIG_KEY} during emptiness check.`, e);
        return true; 
    }
}

/** Validate + persist the target config. Throws with an honest message. */
export async function setTargetConfig(
  repoRaw: string | null | undefined,
  branch?: string | null
): Promise<TargetRepoConfig> {
  if (typeof repoRaw !== 'string' || repoRaw.trim().length === 0) {
    throw new Error("Repository raw string must be a non-empty string to set target configuration.");
  }
  const repo = normalizeTargetRepo(repoRaw);
  if (!validTargetRepoFormat(repo)) {
    throw new Error(`Invalid repo format "${repoRaw}" — expected owner/name`);
  }
  
  let branchValue: string | null = null;
  if (typeof branch === 'string') {
    const b = branch.trim();
    if (b.length > 0) {
      if (!validTargetBranchFormat(b)) {
        throw new Error(`Invalid branch "${b}" — must be a valid git branch name (no whitespace, no "..", no leading '-', max 120 chars)`);
      }
      branchValue = b;
    }
  }
  
  const config: TargetRepoConfig = {
    repo,
    branch: branchValue,
  };

  // Use transaction to ensure atomic update. Explicit timeout/maxWait
  // (2026-12-30, run 52740235896): the 5s interactive-transaction default
  // expired under the runner's SQLite pool contention — "Transaction API
  // error: Transaction already closed ... 5000 ms". 30s matches the
  // socket/pool timeouts now set in the workflow's DATABASE_URL.
  await db.$transaction(async (tx) => {
    const existing = await tx.systemFlag.findUnique({ where: { key: CONFIG_KEY } });
    if (existing) {
      await tx.systemFlag.update({
        where: { key: CONFIG_KEY },
        data: {
          value: JSON.stringify(config),
          setBy: "target-mode",
          reason: "operator set target repository",
        },
      });
    } else {
      await tx.systemFlag.create({
        data: {
          key: CONFIG_KEY,
          value: JSON.stringify(config),
          setBy: "target-mode",
          reason: "operator set target repository",
        },
      });
    }
  }, { timeout: 30_000, maxWait: 30_000 });
  
  return config;
}

/** Disconnect the target (idempotent). Returns true if a config existed. */
export async function clearTargetConfig(): Promise<boolean> {
  if (!CONFIG_KEY) {
    throw new Error('CONFIG_KEY is not defined - cannot clear target configuration');
  }
  try {
    const existing = await db.systemFlag.findUnique({ where: { key: CONFIG_KEY } });
    if (!existing) return false;
    await db.systemFlag.delete({ where: { key: CONFIG_KEY } });
    return true;
  } catch (error) {
    throw new Error(`Failed to clear target configuration '${CONFIG_KEY}': ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Append-only audit trail: the outcome of the last run attempt. */
export async function recordTargetRun(rec: TargetRunRecord): Promise<void> {
  // Validate 'at' field
  if (!rec.at) {
    throw new Error(`Target run record must include an 'at' field (ISO date string)`);
  }
  const date = new Date(rec.at);
  if (isNaN(date.getTime())) {
    throw new Error(`Invalid date format in 'at' field: ${rec.at} — must be ISO date string`);
  }
  
  // Validate 'repo' field and format
  if (!rec.repo || !validTargetRepoFormat(rec.repo)) {
    throw new Error(`Target run record must include a valid 'repo' field (owner/name format expected)`);
  }
  
  // Validate 'status' field
  const validStatuses: TargetRunStatus[] = ["pushed", "rejected", "no-work", "dry-run", "failed"];
  if (!validStatuses.includes(rec.status)) {
    throw new Error(`Invalid status '${rec.status}' — must be one of: ${validStatuses.join(', ')}`);
  }
  
  // Validate optional 'file' field if present
  if (rec.file !== undefined) {
    if (typeof rec.file !== 'string' || rec.file.trim().length === 0) {
      throw new Error("Target run record 'file' must be a non-empty string if provided");
    }
  }
  
  // Validate optional 'branch' field if present
  if (rec.branch !== undefined) {
    if (typeof rec.branch !== 'string' || !validTargetBranchFormat(rec.branch)) {
      throw new Error(`Invalid branch format in record: ${rec.branch} — must be a valid git branch name`);
    }
  }
  
  // Validate optional 'commitSha' field if present
  if (rec.commitSha !== undefined) {
    if (typeof rec.commitSha !== 'string' || rec.commitSha.trim().length === 0) {
      throw new Error("Target run record 'commitSha' must be a non-empty string if provided");
    }
  }
  
  try {
    const now = new Date().toISOString();
    // Explicit timeout/maxWait (2026-12-30, run 52740235896): the 5s
    // interactive-transaction default expired under the runner's SQLite
    // pool contention — same failure mode as the CONFIG_KEY transaction
    // above; 30s matches the workflow's socket/pool timeouts.
    await db.$transaction(async (tx) => {
      const existing = await tx.systemFlag.findUnique({ where: { key: LAST_RUN_KEY } });
      
      // Create a copy of rec and add necessary audit fields, ensuring we only add fields defined in TargetRunRecord
      const dataToStore: TargetRunRecord = {
        ...rec,
        at: rec.at, // Preserve original 'at' from input record
        reason: `run ${rec.status}`, // Default reason based on status
      };
      
      if (existing) {
        await tx.systemFlag.update({
          where: { key: LAST_RUN_KEY },
          data: {
            value: JSON.stringify(dataToStore),
            setBy: "target-mode",
            reason: `run ${rec.status}`,
            updatedAt: now, // Keep updatedAt for DB tracking, even if not in TargetRunRecord interface
          },
        });
      } else {
        await tx.systemFlag.create({
          data: {
            key: LAST_RUN_KEY,
            value: JSON.stringify(dataToStore),
            setBy: "target-mode",
            reason: `run ${rec.status}`,
            updatedAt: now,
          },
        });
      }
    }, { timeout: 30_000, maxWait: 30_000 });
  } catch (error) {
    console.error(`Failed to record target run audit trail ${LAST_RUN_KEY} for status ${rec.status}. The preceding run result is unaffected:`, error);
    // the audit trail must never crash a run that already completed
  }
}

export async function getTargetLastRun(): Promise<TargetRunRecord | null> {
  try {
    const row = await db.systemFlag.findUnique({ where: { key: LAST_RUN_KEY } });
    if (!row || !row.value) return null;
    const parsed = JSON.parse(row.value) as TargetRunRecord;
    // Validate parsed object structure
    if (!parsed?.at) {
      console.error(`Last run record found but invalid format for key ${LAST_RUN_KEY}. Missing required field (at). Parsed data:`, parsed);
      return null;
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`Failed to parse last run record JSON for key ${LAST_RUN_KEY}. Check DB value integrity. Error:`, error);
    } else {
      console.error(`Database error while fetching last run record ${LAST_RUN_KEY}:`, error);
    }
    return null;
  }
}

/**
 * Resolve the GitHub credential for a target run:
 * client token → stored (sealed) push-target PAT → null (unauthenticated).
 * The token NEVER leaves the server; callers use it in Authorization
 * headers only.
 */
export async function resolveTargetToken(clientToken?: string): Promise<string | null> {
  if (clientToken) return clientToken;
  try {
    const stored = await getStoredTarget();
    if (stored?.token) return stored.token;
    return null;
  } catch (error) {
    console.error("Failed to get stored target token from push-target service:", error);
    return null;
  }
}